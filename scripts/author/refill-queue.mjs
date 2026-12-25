/**
 * 법률사무소 위드윤 — 예약분 자동 보충
 *
 *   node scripts/author/refill-queue.mjs             대기가 THRESHOLD 미만이면 TARGET 까지 채운다
 *   node scripts/author/refill-queue.mjs --force 10  대기와 무관하게 10건 추가
 *   node scripts/author/refill-queue.mjs --check     쓰지 않고 현재 큐 상태만 출력
 *
 * 하는 일
 *   1) blog/scheduled.json 의 대기 편수를 센다
 *   2) 부족하면 하루 PER_DAY 건씩 자리를 만들고 주제를 배정한다(기존 글과 겹치지 않는 것만)
 *   3) 하루치씩 claude 를 headless 로 띄워 content/drafts/<slug>.json 을 쓰게 한다
 *   4) 배치마다 렌더링 → 주소 정규화 → 점검(verify) → 큐 적재(enqueue) 를 돌린다
 *      렌더러의 컴플라이언스 검사(전문 표기·결과 보장)와 verify 의 분량 기준을 통과해야 넘어간다
 *      실패하면 그 배치를 되돌리고 다시 쓰게 한다(최대 RETRY 회)
 *   5) 실패하면 바탕화면에 알림 파일을 남긴다
 *
 * 발행은 .github/workflows/publish-scheduled.yml 이 매일 00:05 KST 에 한다.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const DRAFTS = path.join(ROOT, 'content', 'drafts');
const BLOG = path.join(ROOT, 'blog');
const LOG = path.join(ROOT, 'refill.log');
const LOCK = path.join(ROOT, '.refill.lock');
const DESK = path.join(process.env.USERPROFILE || '', 'Desktop', '위드윤_칼럼보충_실패.txt');

const THRESHOLD = 10;   // 대기가 이 편수 미만이면 보충 (하루 2건 → 5일치)
const TARGET = 20;      // 보충 후 목표 대기 편수 (10일치)
const PER_DAY = 2;
const MAX_ADD = 60;
const RETRY = 2;
const BATCH_TIMEOUT = 30 * 60 * 1000;

const CLAUDE = [
  'C:\\Users\\c\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe\\claude.exe',
  'claude',
].find((p) => p === 'claude' || fs.existsSync(p));

/* ---------- 주제 풀 ----------
 * 기존 100편과 겹치지 않는 것만 담았다. slug 는 그대로 주소가 되므로 바꾸지 않는다.
 * hub 가 있으면 분야 안내 페이지로 연결된다(practice 아래 실제 존재하는 것만).
 */
const TOPICS = [
  /* 2026-12-25 배정표가 0개였다. 대기 12편(12/31)이 끝나면 발행이 끊긴다.
   *
   * 네이버 광고 API 가 403(Invalid API-KEY) 이라 이번엔 검색량을 못 쟀다.
   * 그래서 괄호에 회수를 적지 않았다 — 키가 풀리면 순서를 다시 깔아야 한다.
   * 보충은 이 배열을 앞에서부터 꺼내 쓴다. 연말이라 음주·교통을 맨 앞에 뒀다.
   * 발행 245편 중 음주는 4편뿐이고 숙취운전·동승자·주차장은 0편이었다.
   */
  { slug: 'dui-next-morning-hangover', topic: '다음 날 아침 숙취운전, 분해 시간과 수치가 남는 이유', category: '형사', hub: 'dui' },
  { slug: 'dui-passenger-aiding', topic: '음주운전 동승자가 받는 방조 혐의의 범위', category: '형사', hub: 'dui' },
  { slug: 'dui-parking-lot-road', topic: '주차장·아파트 단지에서도 음주운전이 되는 자리', category: '형사', hub: 'dui' },
  { slug: 'dui-vehicle-confiscation', topic: '상습 음주운전에서 차량을 몰수하는 기준', category: '형사', hub: 'dui' },
  { slug: 'dui-breath-vs-blood', topic: '호흡 측정과 채혈 측정이 다를 때 어느 쪽을 쓰나', category: '형사', hub: 'dui' },
  { slug: 'traffic-hit-and-run-standard', topic: '뺑소니로 보는 기준 — 구호조치를 안 한 것으로 읽히는 행동', category: '형사', hub: 'criminal' },
  { slug: 'traffic-crosswalk-accident', topic: '횡단보도 사고에서 신호와 과실이 갈리는 지점', category: '형사', hub: 'criminal' },
  { slug: 'traffic-scooter-accident', topic: '전동킥보드 사고, 차로 보는 범위와 보험 공백', category: '형사', hub: 'criminal' },
  { slug: 'traffic-criminal-settlement-order', topic: '교통사고에서 형사합의와 보험합의를 따로 보는 이유', category: '형사', hub: 'criminal' },
  { slug: 'insurance-fraud-exaggeration', topic: '보험사기로 넘어가는 선 — 과장 청구와 허위 청구', category: '형사', hub: 'criminal' },
  /* 아래는 분야 자체가 비어 있던 쪽이다(산재 0편·상속 1편). */
  { slug: 'industrial-accident-procedure', topic: '산재 신청을 회사가 안 해 줄 때 직접 하는 순서', category: '민사', hub: null },
  { slug: 'disability-grade-appeal', topic: '장해등급이 낮게 나왔을 때 다투는 길', category: '민사', hub: null },
  { slug: 'commute-accident-scope', topic: '출퇴근 재해, 경로를 벗어나면 달라지는 판단', category: '민사', hub: null },
  { slug: 'unfair-dismissal-period', topic: '부당해고 구제신청 3개월 기한과 준비할 자료', category: '민사', hub: null },
  { slug: 'severance-pay-average-wage', topic: '퇴직금 평균임금에 들어가는 항목과 빠지는 항목', category: '민사', hub: null },
  { slug: 'inheritance-limited-acceptance', topic: '상속포기와 한정승인, 3개월 안에 갈라야 하는 이유', category: '민사', hub: null },
  { slug: 'legal-reserve-claim-period', topic: '유류분 청구의 기간과 계산에 넣는 재산', category: '민사', hub: null },
  { slug: 'special-assault-dangerous-object', topic: '특수폭행에서 위험한 물건으로 보는 범위', category: '형사', hub: 'criminal' },
  { slug: 'drug-first-offense-treatment', topic: '마약 초범, 치료와 교육이 양형에 닿는 지점', category: '형사', hub: 'criminal' },
  { slug: 'obstruction-business-line', topic: '업무방해와 정당한 항의를 가르는 선', category: '형사', hub: 'criminal' },
  { slug: 'true-statement-defamation', topic: '사실적시 명예훼손 — 사실이어도 처벌되는 이유', category: '형사', hub: 'criminal' },
  { slug: 'debt-nonexistence-suit', topic: '채무부존재확인소송, 먼저 소를 거는 쪽이 되는 경우', category: '민사', hub: null },
  /* 2026-11-17 주제가 바닥나 보충이 "배정할 주제가 남지 않았습니다" 로 멈췄다.
   * 대기 3편이라 이틀 뒤면 발행이 끊길 상황이었다.
   *
   * 이번에는 지역을 빼고 **절차·서식** 쪽을 실측해서 골랐다. 학교폭력에서 본 것과 같다 —
   * 사람들은 변호사를 찾기 전에 "이제 뭐가 어떻게 되나" 를 먼저 검색한다.
   *   지급명령신청 13,280 · 형사소송법 12,710 · 피의자 9,910 · 교통사고합의금 9,640 ·
   *   보험금청구 7,470 · 과태료 6,140 · 공탁금 5,910 · 차용증양식 22,600 ·
   *   임대차계약서 11,860 · 위임장 10,940
   *
   * 서식(차용증·위임장)은 검색량이 크지만 '양식 받으러' 오는 사람이라 상담으로 잘 안 간다.
   * 그래서 서식 자체가 아니라 **그 서식이 분쟁이 됐을 때**를 다룬다
   * (차용증이 없을 때 대여금을 어떻게 다투나).
   *
   * 법률사무소 위드윤이 실제로 맡는 범위(형사·성범죄·이혼가사·민사) 안에서만 골랐다. */
  { slug: 'payment-order-application-guide', topic: '지급명령 신청과 이의신청 2주 (지급명령신청 13,280회)', category: '민사', hub: null },
  { slug: 'suspect-status-what-changes', topic: '참고인에서 피의자로 바뀌면 달라지는 것 (피의자 9,910회)', category: '형사', hub: 'criminal' },
  { slug: 'traffic-accident-settlement-amount', topic: '교통사고 합의금은 무엇으로 정해지나 (교통사고합의금 9,640회)', category: '음주·교통', hub: 'dui' },
  { slug: 'deposit-money-criminal-case', topic: '합의가 안 될 때 공탁 (공탁금 5,910회)', category: '형사', hub: 'criminal' },
  { slug: 'loan-without-iou-dispute', topic: '차용증이 없는 돈을 돌려받으려면 (차용증양식 22,600회)', category: '민사', hub: null },
  { slug: 'lease-contract-dispute-points', topic: '임대차계약서에서 다툼이 되는 줄 (임대차계약서 11,860회)', category: '민사', hub: null },
  { slug: 'insurance-claim-rejected-response', topic: '보험금이 거절됐을 때 (보험금청구 7,470회)', category: '민사', hub: null },
  { slug: 'fine-vs-penalty-difference', topic: '과태료와 벌금은 어떻게 다른가 (과태료 6,140회)', category: '형사', hub: 'criminal' },
  { slug: 'court-case-lookup-how', topic: '법원 사건조회로 내 사건을 확인하는 법 (법원사건조회 59,500회)', category: '민사', hub: null },
  { slug: 'noise-complaint-legal-steps', topic: '층간소음 신고 뒤 법으로 갈 수 있는 선 (층간소음신고 12,340회)', category: '민사', hub: null },
  { slug: 'power-of-attorney-scope', topic: '위임장을 써 줄 때 범위를 어디까지 (위임장 10,940회)', category: '민사', hub: null },
  { slug: 'criminal-procedure-stages-map', topic: '수사부터 재판까지 단계별로 무엇이 정해지나 (형사소송법 12,710회)', category: '형사', hub: 'criminal' },

  /* 2026-11-16 학교폭력 — 절차 쪽이 통째로 비어 있었다.
   *
   * 세 사이트(태앤규·위드윤·울산) 제목을 훑어 보니 아래 말이 한 편도 없었다.
   *   학폭위절차 3,310 · 학폭신고 2,660 · 학교폭력사례 2,740 ·
   *   학폭위 1,640 · 학교폭력심의위원회 1,550 · 학교폭력위원회 1,570
   * 합치면 월 1만 회가 넘는다.
   *
   * 서울권은 '서울학폭변호사' 같은 지역형이 월 100회도 안 나온다.
   * 학교폭력은 지역으로 안 찾고 **절차로 찾는다** — 신고를 받은 보호자가
   * "이제 뭐가 어떻게 되나" 를 검색하기 때문이다. 그래서 지역을 붙이지 않는다. */
  { slug: 'school-violence-committee-procedure', topic: '학폭위절차 — 신고부터 처분까지의 날짜 (학폭위절차 3,310회)', category: '형사', hub: 'criminal' },
  { slug: 'school-violence-report-first-day', topic: '학폭신고 연락을 받은 날 (학폭신고 2,660회)', category: '형사', hub: 'criminal' },
  { slug: 'school-violence-measures-record', topic: '조치 1호~9호와 생활기록부 (학교폭력심의위원회 1,550회)', category: '형사', hub: 'criminal' },

  /* 2026-11-02 주변지역 — 지역+분야 변호사.
   *
   * 사무소는 서초대로다. 그런데 사건은 구 경계를 안 따른다. 실측해 보니
   * 서초 밖 수요가 서초보다 크다.
   *   서울변호사 7,330 · 송파변호사 4,660 · 강남변호사 3,020 · 서초변호사 2,510
   *   서초구변호사 1,950 · 서초동변호사 1,690 · 강동구변호사 1,290
   *   용산변호사 400 · 동작구변호사 325 · 과천변호사 275 · 관악구변호사 100
   *
   * 두 가지가 보인다.
   * 하나, '지역+변호사' 가 '지역+분야변호사' 보다 훨씬 크다 — 사람들은 분야를
   * 좁히기 전에 지역으로 먼저 찾는다. 그래서 분야 없는 형태를 먼저 둔다.
   * 둘, 동 단위도 작지 않다(서초동변호사 1,690 · 서초동이혼변호사 1,760).
   * 구가 아니라 동으로 검색하는 사람이 있다는 뜻이라 그 형태도 같이 둔다.
   *
   * 제목 규칙상 괄호 안 검색어가 제목에 붙여 쓰기로 들어가야 한다. */
  { slug: 'songpa-lawyer-first-consult', topic: '송파에서 사건을 맡길 때 확인할 것 (송파변호사 4,660회)', category: '형사', hub: 'criminal' },
  { slug: 'gangnam-criminal-investigation', topic: '강남 사건의 수사 대응 순서 (강남변호사 3,020회)', category: '형사', hub: 'criminal' },
  { slug: 'seocho-gu-lawyer-guide', topic: '서초구에서 상담을 준비하는 방법 (서초구변호사 1,950회)', category: '형사', hub: 'criminal' },
  { slug: 'seochodong-lawyer-office', topic: '서초동 사무소를 찾아오시는 길과 상담 (서초동변호사 1,690회)', category: '형사', hub: 'criminal' },
  { slug: 'seochodong-divorce-consult', topic: '서초동에서 이혼 상담을 받기 전에 (서초동이혼변호사 1,760회)', category: '이혼·가사', hub: 'divorce' },
  { slug: 'gangdong-gu-lawyer-guide', topic: '강동구 사건의 관할과 상담 (강동구변호사 1,290회)', category: '형사', hub: 'criminal' },
  { slug: 'seoul-lawyer-case-entrust', topic: '서울에서 사건을 맡길 때 보는 것 (서울변호사 7,330회)', category: '형사', hub: 'criminal' },
  { slug: 'seocho-divorce-property', topic: '서초 이혼 사건의 재산분할 쟁점 (서초이혼변호사 1,980회)', category: '이혼·가사', hub: 'divorce' },
  { slug: 'yongsan-lawyer-guide', topic: '용산 사건 상담 준비 (용산변호사 400회)', category: '형사', hub: 'criminal' },
  { slug: 'dongjak-gu-lawyer-guide', topic: '동작구 사건의 관할 법원 (동작구변호사 325회)', category: '형사', hub: 'criminal' },
  { slug: 'gwacheon-lawyer-guide', topic: '과천 사건은 어디로 가나 (과천변호사 275회)', category: '형사', hub: 'criminal' },

  /* 2026-11-26 주변지역 2차 — 경기 남부와 서울 서남권.
   *
   * 1차는 서초에 붙은 구만 봤다. 실측해 보니 더 멀리가 더 크다.
   *   수원변호사 8,010 · 남양주변호사 4,700 · 안양변호사 3,640 · 평택변호사 2,880
   *   안산변호사 2,740 · 부천변호사 2,030 · 성남변호사 1,900
   *   강서구변호사 530 · 양천구변호사 340 · 용인변호사 320 · 하남변호사 250
   *
   * 멀다고 뺄 이유가 없다. 형사·가사는 ;;법원 관할;;을 따라 움직이는데
   * 수원지법·안양지원·성남지원은 서초에서 갈 수 있는 거리다.
   * 그래서 글의 축을 "어느 법원으로 가는가"로 잡는다. 지역명만 갈아끼운
   * 같은 글을 찍어내면 구글이 하나만 남긴다 — 관할과 절차가 지역마다 다르다.
   *
   * 제목 규칙상 괄호 안 검색어가 제목에 붙여 쓰기로 들어가야 한다. */
  { slug: 'suwon-lawyer-court-guide', topic: '수원지방법원으로 가는 사건과 상담 준비 (수원변호사 8,010회)', category: '형사', hub: 'criminal' },
  { slug: 'namyangju-lawyer-guide', topic: '남양주 사건의 관할과 첫 상담 (남양주변호사 4,700회)', category: '형사', hub: 'criminal' },
  { slug: 'anyang-lawyer-court-guide', topic: '안양지원 사건은 어떻게 진행되나 (안양변호사 3,640회)', category: '형사', hub: 'criminal' },
  { slug: 'pyeongtaek-lawyer-guide', topic: '평택 사건의 관할 법원과 출석 (평택변호사 2,880회)', category: '형사', hub: 'criminal' },
  { slug: 'ansan-lawyer-guide', topic: '안산 사건을 맡길 때 확인할 것 (안산변호사 2,740회)', category: '형사', hub: 'criminal' },
  { slug: 'bucheon-lawyer-guide', topic: '부천 사건의 관할과 상담 순서 (부천변호사 2,030회)', category: '형사', hub: 'criminal' },
  { slug: 'seongnam-lawyer-court-guide', topic: '성남지원 사건의 진행과 준비 (성남변호사 1,900회)', category: '형사', hub: 'criminal' },
  { slug: 'seongnam-divorce-consult', topic: '성남에서 이혼 상담을 준비하는 법 (성남이혼변호사 520회)', category: '이혼·가사', hub: 'divorce' },
  { slug: 'gangseo-gu-lawyer-guide', topic: '강서구 사건은 어느 법원으로 가나 (강서구변호사 530회)', category: '형사', hub: 'criminal' },
  { slug: 'yangcheon-gu-lawyer-guide', topic: '양천구 사건의 관할과 상담 (양천구변호사 340회)', category: '형사', hub: 'criminal' },
  { slug: 'yongin-lawyer-guide', topic: '용인 사건의 관할 법원 확인 (용인변호사 320회)', category: '형사', hub: 'criminal' },
  { slug: 'hanam-lawyer-guide', topic: '하남 사건을 맡기기 전에 (하남변호사 250회)', category: '형사', hub: 'criminal' },
  /* 2026-12-14 연말 음주단속 시즌. 발행 245편 중 음주운전은 4편뿐이었다.
   * 위험운전치상 0 · 윤창호법 0 · 도주치상 0 으로 절차어가 비어 있다.
   *   음주운전 36,380 · 음주운전벌금 16,150 · 교통사고합의금 8,570 ·
   *   음주운전처벌 6,010 · 음주운전면허취소 4,920 · 비접촉교통사고 1,570 ·
   *   교통사고처리특례법 1,550 · 윤창호법 1,270 · 음주측정거부 1,020 ·
   *   음주운전초범 760 · 도주치상 650 · 음주운전삼진아웃 460
   * 이 블록을 앞에 둬 연말에 먼저 나가게 한다. */
  { slug: 'dui-fine-standard-amount', topic: '음주운전 벌금이 정해지는 기준 (음주운전벌금 16,150회)', category: '음주·교통', hub: 'dui' },
  { slug: 'dui-year-end-checkpoint', topic: '연말 단속에 걸린 그날 밤 (음주운전 36,380회)', category: '음주·교통', hub: 'dui' },
  { slug: 'dui-license-revocation-relief', topic: '면허취소 구제와 형사처벌은 따로 간다 (음주운전면허취소 4,920회)', category: '음주·교통', hub: 'dui' },
  { slug: 'dui-measurement-refusal-weight', topic: '음주측정거부가 더 무거워지는 자리 (음주측정거부 1,020회)', category: '음주·교통', hub: 'dui' },
  { slug: 'dui-first-offense-leniency', topic: '음주운전 초범이 선처받는 사정 (음주운전초범 760회)', category: '음주·교통', hub: 'dui' },
  { slug: 'dui-three-strikes-record', topic: '삼진아웃, 전력은 몇 년까지 따라오나 (음주운전삼진아웃 460회)', category: '음주·교통', hub: 'dui' },
  { slug: 'yunchangho-act-current', topic: '윤창호법이 지금 적용되는 기준 (윤창호법 1,270회)', category: '음주·교통', hub: 'dui' },
  { slug: 'dangerous-driving-injury-line', topic: '위험운전치상과 교통사고가 갈리는 지점 (위험운전치상 470회)', category: '음주·교통', hub: 'dui' },
  { slug: 'traffic-special-act-twelve', topic: '12대 중과실이면 보험으로 안 끝난다 (교통사고처리특례법 1,550회)', category: '음주·교통', hub: 'dui' },
  { slug: 'non-contact-traffic-accident', topic: '닿지 않았는데 책임이 생기는 사고 (비접촉교통사고 1,570회)', category: '음주·교통', hub: 'dui' },
  { slug: 'hit-and-run-injury-scope', topic: '도주치상, 몰랐다는 말이 안 통하는 경우 (도주치상 650회)', category: '음주·교통', hub: 'dui' },
  { slug: 'dui-accident-injury-process', topic: '음주운전으로 사람이 다쳤을 때 (음주운전사고 1,580회)', category: '음주·교통', hub: 'dui' },

  /* 2026-12-14 배정표가 1개 남고 큐가 0편이 됐다. 발행 245편을 훑어 보니
   * 아래가 통째로 비어 있었다. 사무소가 실제로 맡는 범위 안에서만 골랐다.
   *   퇴직금지급기준 32,520 · 산재보험 27,100 · 산재처리방법 8,630 ·
   *   산재휴업급여 7,520 · 사실적시명예훼손 7,700 · 명예훼손 7,160 ·
   *   임금체불 6,700 · 상속포기 5,060 · 모욕죄 4,400 · 한정승인 4,330 ·
   *   유류분청구소송 3,430 · 부당해고기준 3,070
   *
   * 퇴직금계산기 260,200 처럼 큰 말은 계산기를 찾는 수요라 상담으로 안 간다.
   * 지급 기준과 다툼이 생기는 자리를 쓴다. */
  { slug: 'severance-pay-standard', topic: '퇴직금은 언제부터 얼마나 (퇴직금지급기준 32,520회)', category: '민사', hub: null },
  { slug: 'industrial-accident-process', topic: '산재 신청은 어떤 순서로 가나 (산재처리방법 8,630회)', category: '민사', hub: null },
  { slug: 'industrial-accident-leave-pay', topic: '일 못 하는 동안 받는 돈 (산재휴업급여 7,520회)', category: '민사', hub: null },
  { slug: 'wage-arrears-complaint-steps', topic: '임금체불 진정과 그 뒤 (임금체불 6,700회)', category: '민사', hub: null },
  { slug: 'unfair-dismissal-standard', topic: '어디까지가 부당해고인가 (부당해고기준 3,070회)', category: '민사', hub: null },
  { slug: 'truth-defamation-scope', topic: '사실을 말해도 명예훼손이 되는 선 (사실적시명예훼손 7,700회)', category: '형사', hub: 'criminal' },
  { slug: 'insult-crime-requirements', topic: '모욕죄가 되는 말과 안 되는 말 (모욕죄성립요건 4,230회)', category: '형사', hub: 'criminal' },
  { slug: 'defamation-online-post', topic: '인터넷 글이 명예훼손으로 가는 지점 (명예훼손 7,160회)', category: '형사', hub: 'criminal' },
  { slug: 'inheritance-renounce-deadline', topic: '상속포기는 언제까지 (상속포기 5,060회)', category: '민사', hub: null },
  { slug: 'qualified-acceptance-choice', topic: '한정승인과 상속포기 중 어느 쪽 (한정승인 4,330회)', category: '민사', hub: null },
  { slug: 'forced-share-claim-suit', topic: '유류분을 돌려받으려면 (유류분청구소송 3,430회)', category: '민사', hub: null },
  { slug: 'fraud-intent-standard', topic: '빌린 돈과 사기를 가르는 선 (사기 기준)', category: '형사', hub: 'criminal' },
  { slug: 'drug-first-offense-path', topic: '마약 초범의 처분이 갈리는 자리', category: '형사', hub: 'criminal' },
  { slug: 'lease-deposit-not-returned', topic: '보증금을 안 돌려줄 때 (임대차 분쟁)', category: '민사', hub: null },

  { slug: 'special-assault-weapon', topic: '특수폭행 — 위험한 물건 휴대', category: '형사', hub: 'criminal' },
  { slug: 'injury-charge-diagnosis', topic: '상해죄와 진단서의 무게', category: '형사', hub: 'criminal' },
  { slug: 'business-obstruction-guide', topic: '업무방해죄 성립 범위', category: '형사', hub: 'criminal' },
  { slug: 'obstruction-public-duty', topic: '공무집행방해와 직무의 적법성', category: '형사', hub: 'criminal' },
  { slug: 'property-damage-scope', topic: '재물손괴 — 효용을 해한다는 것', category: '형사', hub: 'criminal' },
  { slug: 'theft-intent-standard', topic: '절도죄 불법영득의사', category: '형사', hub: 'criminal' },
  { slug: 'embezzlement-custody', topic: '횡령죄 보관 관계', category: '형사', hub: 'criminal' },
  { slug: 'occupational-embezzlement', topic: '업무상횡령과 단순횡령의 갈림길', category: '형사', hub: 'criminal' },
  { slug: 'breach-of-trust-guide', topic: '배임죄 임무 위배', category: '형사', hub: 'criminal' },
  { slug: 'private-document-forgery', topic: '사문서위조 — 작성 권한', category: '형사', hub: 'criminal' },
  { slug: 'perjury-memory-standard', topic: '위증죄 기억에 반한 진술', category: '형사', hub: 'criminal' },
  { slug: 'evidence-destruction-crime', topic: '증거인멸죄 성립 범위', category: '형사', hub: 'criminal' },
  { slug: 'extortion-crime-guide', topic: '공갈죄와 정당한 권리행사', category: '형사', hub: 'criminal' },
  { slug: 'coercion-crime-guide', topic: '강요죄 의무 없는 일', category: '형사', hub: 'criminal' },
  { slug: 'confinement-crime-guide', topic: '감금죄 이동의 자유', category: '형사', hub: 'criminal' },
  { slug: 'trespass-residence-guide', topic: '주거침입 — 사실상 평온', category: '형사', hub: 'criminal' },
  { slug: 'gambling-place-opening', topic: '도박과 도박장소개설의 구분', category: '형사', hub: 'criminal' },
  { slug: 'drug-first-offense-response', topic: '마약 초범 수사 대응', category: '형사', hub: 'criminal' },
  { slug: 'account-lending-crime', topic: '계좌 대여와 전자금융거래법', category: '형사', hub: 'criminal' },
  { slug: 'voice-phishing-withdrawal', topic: '보이스피싱 인출책 가담 판단', category: '형사', hub: 'criminal' },
  { slug: 'stolen-goods-crime', topic: '장물취득 — 알았는지의 문제', category: '형사', hub: 'criminal' },
  { slug: 'computer-fraud-crime', topic: '컴퓨터등사용사기', category: '형사', hub: 'criminal' },
  { slug: 'child-abuse-response', topic: '아동학대 신고 이후 절차', category: '형사', hub: 'criminal' },
  { slug: 'juvenile-case-procedure', topic: '소년보호사건 처분 단계', category: '형사', hub: 'criminal' },
  { slug: 'summary-order-formal-trial', topic: '약식명령과 정식재판청구', category: '형사', hub: 'criminal' },
  { slug: 'suspension-indictment-guide', topic: '기소유예를 받는다는 것', category: '형사', hub: 'criminal' },
  { slug: 'suspended-sentence-standard', topic: '집행유예 판단 요소', category: '형사', hub: 'criminal' },
  { slug: 'appeal-brief-deadline', topic: '항소이유서 제출 기간', category: '형사', hub: 'criminal' },
  { slug: 'bail-application-guide', topic: '보석 청구 준비', category: '형사', hub: 'criminal' },
  { slug: 'search-seizure-participation', topic: '압수수색 참여권', category: '형사', hub: 'criminal' },
  /* 2026-11-02 사이버성폭력 집중단속 대응.
   * 경찰청 국가수사본부가 2024-11 부터 해마다 1년 단위로 집중단속을 이어 왔다.
   * 2026년 단속(2025-11-17 ~ 2026-10-31) 상반기만 1,446건·1,506명 검거, 87명 구속.
   * 단속 대상에 "구매·소지·시청" 이 명시돼 있고 위장수사가 전년 대비 246% 늘었다.
   * 피의자의 70% 이상이 10·20대다 — 자녀 일로 찾아오는 분이 늘 수밖에 없다.
   * 지금 조사를 받는 사람이 찾는 말이라 뒤로 밀리지 않게 앞에 둔다. */
  { slug: 'cyber-sex-crackdown-scope', topic: '사이버성폭력 집중단속의 범위 (디지털성범죄 2,200회)', category: '성범죄', hub: 'sex-crime' },
  { slug: 'obscene-material-possession-viewing', topic: '소지·시청만으로 조사를 받는 이유 (아동청소년성보호법 2,420회)', category: '성범죄', hub: 'sex-crime' },
  { slug: 'camera-photo-crime-response', topic: '카메라등이용촬영죄 조사 대응 (카메라등이용촬영죄 3,370회)', category: '성범죄', hub: 'sex-crime' },
  { slug: 'undercover-investigation-evidence', topic: '위장수사로 모은 자료의 범위 (압수수색영장 970회)', category: '성범죄', hub: 'sex-crime' },
  { slug: 'overseas-sns-account-identified', topic: '해외 SNS 계정이 특정되는 과정 (디지털포렌식 1,450회)', category: '성범죄', hub: 'sex-crime' },
  { slug: 'teen-digital-sex-crime-parent', topic: '미성년 자녀가 조사 대상이 됐다면 (미성년자성범죄 2,210회)', category: '성범죄', hub: 'sex-crime' },
  { slug: 'phone-seizure-first-steps', topic: '휴대전화를 압수당한 뒤의 순서 (핸드폰포렌식 2,410회)', category: '성범죄', hub: 'sex-crime' },
  { slug: 'sex-crime-side-measures-scope', topic: '유죄가 되면 함께 정해지는 부수처분 (기소유예 9,260회)', category: '성범죄', hub: 'sex-crime' },
  { slug: 'quasi-rape-consent-issue', topic: '유사강간 혐의 대응', category: '성범죄', hub: 'sex-crime' },
  { slug: 'crowded-place-molestation', topic: '공중밀집장소 추행', category: '성범죄', hub: 'sex-crime' },
  { slug: 'telecom-obscenity-crime', topic: '통신매체이용음란', category: '성범죄', hub: 'sex-crime' },
  { slug: 'sexual-purpose-intrusion', topic: '성적 목적 다중이용장소 침입', category: '성범죄', hub: 'sex-crime' },
  { slug: 'sex-offender-registration', topic: '신상정보 등록과 공개', category: '성범죄', hub: 'sex-crime' },
  { slug: 'victim-public-defender', topic: '성범죄 피해자 국선변호사', category: '성범죄', hub: 'sex-crime' },
  { slug: 'visitation-enforcement', topic: '면접교섭 이행 확보', category: '이혼·가사', hub: 'divorce' },
  { slug: 'parental-authority-change', topic: '친권자 변경 요건', category: '이혼·가사', hub: 'divorce' },
  { slug: 'child-support-enforcement', topic: '양육비 미지급 이행확보', category: '이혼·가사', hub: 'divorce' },
  { slug: 'property-disclosure-order', topic: '재산명시와 재산조회', category: '이혼·가사', hub: 'divorce' },
  { slug: 'inheritance-renunciation', topic: '상속포기 기간 계산', category: '이혼·가사', hub: null },
  { slug: 'qualified-acceptance-guide', topic: '한정승인 재산목록', category: '이혼·가사', hub: null },
  { slug: 'legal-reserve-share', topic: '유류분 산정 기초', category: '이혼·가사', hub: null },
  { slug: 'contribution-share-guide', topic: '기여분 주장', category: '이혼·가사', hub: null },
  { slug: 'marriage-nullity-guide', topic: '혼인무효와 혼인취소', category: '이혼·가사', hub: 'divorce' },
  { slug: 'domestic-violence-order', topic: '가정폭력 접근금지 결정', category: '이혼·가사', hub: 'divorce' },
  { slug: 'surname-change-petition', topic: '성·본 변경 허가', category: '이혼·가사', hub: 'divorce' },
  { slug: 'paternity-claim-guide', topic: '인지청구와 친생자 관계', category: '이혼·가사', hub: 'divorce' },
  { slug: 'affair-evidence-collection', topic: '상간 소송 증거 수집의 한계', category: '이혼·가사', hub: 'affair-lawsuit' },
  { slug: 'affair-defense-response', topic: '상간 소송을 당한 쪽의 방어', category: '이혼·가사', hub: 'affair-lawsuit' },
  { slug: 'dui-refusal-measurement', topic: '음주측정거부 성립', category: '음주·교통', hub: 'dui' },
  { slug: 'unlicensed-driving-guide', topic: '무면허운전 인식 문제', category: '음주·교통', hub: 'dui' },
  { slug: 'reckless-driving-repeat', topic: '난폭운전 행위 반복', category: '음주·교통', hub: 'dui' },
  { slug: 'road-rage-weapon-issue', topic: '보복운전 위험한 물건', category: '음주·교통', hub: 'dui' },
  { slug: 'school-zone-accident', topic: '어린이보호구역 사고', category: '음주·교통', hub: 'dui' },
  { slug: 'failure-to-take-measures', topic: '사고후미조치 조치 범위', category: '음주·교통', hub: 'dui' },
  { slug: 'license-revocation-appeal', topic: '면허취소 행정심판 기간', category: '음주·교통', hub: 'dui' },
  { slug: 'eviction-lawsuit-guide', topic: '명도소송 점유 이전', category: '민사', hub: null },
  { slug: 'payment-order-objection', topic: '지급명령 이의 절차', category: '민사', hub: null },
  { slug: 'provisional-attachment', topic: '가압류 보전의 필요성', category: '민사', hub: null },
  { slug: 'loan-claim-evidence', topic: '대여금 청구와 차용증 없는 돈', category: '민사', hub: null },
  { slug: 'goods-payment-claim', topic: '물품대금 청구와 거래 특정', category: '민사', hub: null },
  { slug: 'construction-payment-claim', topic: '공사대금 기성고 산정', category: '민사', hub: null },
  { slug: 'lease-deposit-return', topic: '임대차보증금 반환과 대항력', category: '민사', hub: null },
  { slug: 'floor-noise-dispute', topic: '층간소음 분쟁의 수인한도', category: '민사', hub: null },
  { slug: 'defect-repair-claim', topic: '하자보수 청구 기간', category: '민사', hub: null },
  { slug: 'nominal-trust-property', topic: '명의신탁 부동산의 귀속', category: '민사', hub: null },
  { slug: 'debt-collection-limits', topic: '채권추심에서 넘지 말아야 할 선', category: '민사', hub: null },
  { slug: 'small-claims-procedure', topic: '소액사건 심판 절차', category: '민사', hub: null },
  { slug: 'jury-trial-choice', topic: '국민참여재판을 고를 때', category: '형사', hub: 'criminal' },
  { slug: 'harboring-criminal-guide', topic: '범인도피와 단순히 말하지 않은 것', category: '형사', hub: 'criminal' },
  { slug: 'juvenile-under-fourteen', topic: '촉법소년 처리 절차', category: '형사', hub: 'criminal' },
  { slug: 'summary-judgment-court', topic: '즉결심판과 정식재판', category: '형사', hub: 'criminal' },
  { slug: 'sentence-suspension-guide', topic: '선고유예의 요건', category: '형사', hub: 'criminal' },

  /* ---- 2026-10-12 보충 ----
   * 앞의 74개를 10/03 에 다 쓰고 그날부터 열흘간 "배정할 주제가 남지 않았습니다" 만
   * 찍히며 조용히 멈춰 있었다(발행 173편 · 대기 0편). 배정표가 마르면 실패가 아니라
   * "할 일 없음" 으로 끝나 알림이 뜨지 않는다.
   *
   * 이번에는 네이버 검색광고 실측 검색량을 보고 골랐다(괄호 안, 2026-10-12 기준).
   * 기존 183편 제목에 그 말이 이미 들어간 주제는 뺐다.
   * 큰 검색어는 글 한 편으로 1위를 잡기 어렵지만, 그만큼 롱테일 변형이 딸려 온다.
   */
  // 이혼·가사 — 이 사이트에서 가장 큰 수요인데 14편뿐이었다
  { slug: 'divorce-agreement-procedure', topic: '협의이혼 절차와 숙려기간 (협의이혼절차 11,280회)', category: '이혼·가사', hub: 'divorce' },
  { slug: 'divorce-grounds-six', topic: '재판상 이혼사유 여섯 가지 (이혼사유 9,150회)', category: '이혼·가사', hub: 'divorce' },
  { slug: 'divorce-documents-list', topic: '이혼에 필요한 서류와 준비 순서 (이혼서류 8,860회)', category: '이혼·가사', hub: 'divorce' },
  { slug: 'divorce-property-division-standard', topic: '이혼 재산분할 기여도 산정 (이혼재산분할 8,430회)', category: '이혼·가사', hub: 'divorce' },
  { slug: 'divorce-at-fault-spouse', topic: '유책배우자도 이혼을 청구할 수 있나 (유책배우자 7,850회)', category: '이혼·가사', hub: 'divorce' },
  { slug: 'de-facto-marriage-division', topic: '사실혼 재산분할의 범위 (사실혼재산분할 6,690회)', category: '이혼·가사', hub: 'divorce' },
  // 형사 — 사실적시 명예훼손은 상담에서 가장 자주 갈리는 지점이다
  { slug: 'defamation-true-statement', topic: '사실을 말해도 명예훼손이 되는 경우 (사실적시명예훼손 8,130회)', category: '형사', hub: 'criminal' },

  /* ---- 2026-10-14 2차 보충 ----
   * 1차로 7편만 넣어 2주치뿐이었다. 평일 2편이면 열흘이면 또 마른다.
   * 큰 검색어 중 183편 제목에 아직 안 들어간 것만 골랐다(괄호 안은 실측 월간 검색수).
   */
  // 음주·교통 — 183편 중 7편뿐인데 검색 수요는 이 사이트에서 가장 두껍다
  { slug: 'dui-fine-standard', topic: '음주운전 벌금이 정해지는 기준 (음주운전벌금 16,030회)', category: '음주·교통', hub: 'dui' },
  { slug: 'dui-punishment-by-level', topic: '음주운전 처벌 수치 구간별 정리 (음주운전처벌 7,510회 · 음주운전수치 4,400회)', category: '음주·교통', hub: 'dui' },
  { slug: 'traffic-twelve-major-faults', topic: '12대 중과실 — 보험으로 끝나지 않는 사고 (12대중과실 9,780회)', category: '음주·교통', hub: 'dui' },
  { slug: 'traffic-settlement-amount', topic: '교통사고 합의금 산정 항목 (교통사고합의금 11,500회)', category: '음주·교통', hub: 'dui' },
  { slug: 'parking-hit-and-run', topic: '주차 뺑소니 — 성립과 처벌 (주차뺑소니처벌 4,120회)', category: '음주·교통', hub: 'dui' },
  // 성범죄 — 6편뿐이었다. 통매음은 검색이 9,210회인데 한 편도 없었다
  // 이혼·가사 — 상간 소송은 변형 검색어까지 합치면 2만 회가 넘는다
  { slug: 'affair-lawsuit-damages', topic: '상간자 소송 위자료가 갈리는 요소 (상간녀소송 8,480회 · 상간소송 8,040회)', category: '이혼·가사', hub: 'affair-lawsuit' },
  { slug: 'divorce-by-agreement-guide', topic: '합의이혼으로 끝낼 때 빠뜨리는 것 (합의이혼 9,320회)', category: '이혼·가사', hub: 'divorce' },
  { slug: 'reserved-portion-claim-suit', topic: '유류분 반환청구 소송 순서 (유류분청구소송 5,270회)', category: '민사', hub: null },

  /* ---- 2026-10-25 3차 보충 ----
   * 2차로 넣은 12편도 열흘 만에 다 썼다. 평일 2편이면 그 속도가 맞다.
   * 이번에는 한 달 치를 넣는다.
   *
   * 이번 묶음부터 제목 규칙이 붙었다 — 괄호 안 검색어를 띄어쓰기 없이 제목에 넣는다.
   * 2차로 넣은 일곱 편이 "음주운전 벌금" 처럼 띄어 쓴 제목으로 나가 정작
   * 음주운전벌금(16,030회) 검색에는 걸리지 않았다. 검사에서 막게 했다.
   */
  { slug: 'payment-order-application', topic: '지급명령 신청서 작성과 절차 (지급명령신청 11,840회 · 지급명령 4,800회)', category: '민사', hub: null },
  { slug: 'stalking-punishment-act', topic: '스토킹처벌법 성립 요건과 처분 (스토킹처벌법 7,770회)', category: '형사', hub: 'criminal' },
  { slug: 'molestation-punishment-standard', topic: '성추행 처벌 수위를 가르는 요소 (성추행처벌 4,480회 · 성추행기준 3,230회)', category: '성범죄', hub: 'sex-crime' },
  { slug: 'assault-settlement-amount', topic: '폭행 합의금은 어떻게 정해지나 (폭행합의금 3,540회)', category: '형사', hub: 'criminal' },
  { slug: 'account-seizure-release', topic: '통장이 압류됐을 때 푸는 순서 (압류통장해지 2,030회)', category: '민사', hub: null },
  { slug: 'sexual-assault-settlement', topic: '성범죄 합의가 처분에 미치는 범위 (성폭행합의금 2,020회)', category: '성범죄', hub: 'sex-crime' },
  { slug: 'molestation-complaint-filing', topic: '성추행 고소장을 낼 때 정리할 것 (성추행고소장 2,010회)', category: '성범죄', hub: 'sex-crime' },
  { slug: 'grooming-crime-scope', topic: '그루밍 성범죄로 보는 기준 (그루밍성범죄 2,020회)', category: '성범죄', hub: 'sex-crime' },
  { slug: 'digital-sex-crime-punishment', topic: '디지털 성범죄 처벌 범위 (디지털성범죄처벌 2,020회)', category: '성범죄', hub: 'sex-crime' },
  { slug: 'molestation-causing-injury', topic: '강제추행치상으로 죄명이 올라가는 때 (강제추행치상 2,010회)', category: '성범죄', hub: 'sex-crime' },
];

/* ---------- 로그 ---------- */
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
function log(msg) {
  const line = `[${stamp()}] ${msg}`;
  console.log(line);
  try { fs.appendFileSync(LOG, line + '\n'); } catch { }
}
const unlock = () => { try { fs.rmSync(LOCK); } catch { } };
function fail(msg, detail = '') {
  log('!! ' + msg);
  if (detail) log(String(detail).slice(0, 800));
  try {
    fs.writeFileSync(DESK,
      `${stamp()}\n위드윤 칼럼 예약분 자동 보충에 실패했습니다.\n\n${msg}\n\n${String(detail).slice(0, 1500)}\n\n` +
      `확인하려면 저장소에서:\n  node scripts/author/refill-queue.mjs --check\n  node scripts/author/verify.mjs\n`);
  } catch { }
  unlock();
  process.exit(1);
}

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
const writeJson = (p, v) => fs.writeFileSync(p, `${JSON.stringify(v, null, 2)}\n`, 'utf8');
const addDays = (iso, n) => {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const TODAY = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);

const node = (args) => execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/* 2026-12-01 글마다 다른 카드 썸네일을 만든다.
 *
 * 렌더러는 images/cards/<slug>.jpg 가 있으면 그걸 og:image 로 쓰고,
 * 없으면 og-image.jpg 로 돌아간다. 여기서 안 만들면 새 글만 옛 그림이 된다.
 *
 * pwsh 로 부른다 — 구버전 powershell(5.1)은 이 스크립트를 CP949 로 읽어
 * 한글이 깨지고 파싱부터 실패한다.
 * 실패해도 넘어간다. ;;그림 한 장 때문에 글이 안 나가면 안 된다.;; */
const makeCards = () => {
  try {
    const out = execFileSync('pwsh', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(HERE, 'make-cards.ps1'), '-All',
    ], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    log(`  카드: ${String(out).trim()}`);
  } catch (e) {
    log(`  !! 카드 생성 실패(건너뜀) — ${String(e.message).slice(0, 120)}`);
  }
};

/* ---------- 본체 ---------- */
const argv = process.argv.slice(2);
const CHECK = argv.includes('--check');
const GIT = argv.includes('--git');
const fi = argv.indexOf('--force');
const FORCE = fi >= 0 ? Math.max(1, Math.min(MAX_ADD, Number(argv[fi + 1]) || PER_DAY)) : 0;

// 발행(publish-scheduled.yml)은 GitHub 에서 돈다. 큐가 올라가야 실제로 나간다.
const git = (args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
function gitPull() {
  try {
    git(['fetch', 'origin', 'main']);
    // posts.json·scheduled.json 은 발행 워크플로가 원격에서 계속 고친다.
    // 여기서 중단된 실행이 남긴 로컬 수정이 겹치면 ff-only 병합이 막힌다.
    // 두 파일은 초안에서 다시 만들 수 있으므로 로컬 것을 버리고 원격을 받은 뒤
    // enqueue 로 재구성한다. 그러면 큐가 항상 "원격 + 초안" 으로 결정된다.
    try { git(['checkout', '--', 'blog/posts.json', 'blog/scheduled.json']); } catch { }
    git(['merge', '--ff-only', 'origin/main']);
    log('원격 변경분 반영 완료');
    node([path.join(HERE, 'enqueue.mjs')]);
    log('초안 기준으로 큐 재구성 완료');
  } catch (e) {
    fail('로컬과 원격이 갈라져 있어 중단했습니다', String(e.stdout || e.stderr || e.message));
  }
}
function gitPush(count) {
  try {
    git(['add', '-A']);
    git(['-c', 'user.name=publish-bot', '-c', 'user.email=bot@auto.local',
      'commit', '-m', `칼럼 예약분 ${count}편 자동 보충`]);
    git(['push', 'origin', 'main']);
    log('GitHub 푸시 완료 — 예약발행 워크플로가 이어받습니다');
  } catch (e) {
    fail('푸시에 실패했습니다 (글은 로컬에 있습니다)', String(e.stdout || e.stderr || e.message));
  }
}

const postsPath = path.join(BLOG, 'posts.json');
const queuePath = path.join(BLOG, 'scheduled.json');
let posts = readJson(postsPath);
let queue = readJson(queuePath);

log(`─── 큐 점검 (KST ${TODAY}) ─── 발행 ${posts.length}편 · 대기 ${queue.length}편`);
if (CHECK) {
  queue.slice().sort((a, b) => a.publishAt.localeCompare(b.publishAt))
    .forEach((q) => console.log(`  ${q.publishAt}  ${q.slug}  ${q.title}`));
  process.exit(0);
}

if (fs.existsSync(LOCK)) {
  if (Date.now() - fs.statSync(LOCK).mtimeMs < BATCH_TIMEOUT * 2) { log('이미 실행 중 — 종료'); process.exit(0); }
  log('오래된 잠금 파일 제거'); unlock();
}

if (GIT) { gitPull(); posts = readJson(postsPath); queue = readJson(queuePath); }

let need = FORCE || (queue.length < THRESHOLD ? Math.min(MAX_ADD, TARGET - queue.length) : 0);
if (need <= 0) { log(`대기 ${queue.length}편 — 보충 불필요 (기준 ${THRESHOLD}편)`); process.exit(0); }
if (need % PER_DAY) need += PER_DAY - (need % PER_DAY);

const known = new Set([...posts, ...queue].map((x) => x.slug));
if (fs.existsSync(DRAFTS)) fs.readdirSync(DRAFTS).filter((f) => f.endsWith('.json'))
  .forEach((f) => known.add(f.replace(/\.json$/, '')));

const BANK_LEFT = TOPICS.filter((t) => !known.has(t.slug)).length;
// 2026-12-25 중앙 감시(publish-watch)가 읽는 숫자. 20개 밑이면 알린다.
try {
  fs.writeFileSync(path.join(ROOT, '.bank-left'),
    JSON.stringify({ left: BANK_LEFT, at: new Date().toISOString() }) + '\n');
} catch { }
const pool = TOPICS.filter((t) => !known.has(t.slug)).slice(0, need);
if (!pool.length) fail('배정할 주제가 남지 않았습니다', 'TOPICS 목록을 늘려야 합니다.');
if (pool.length < need) log(`※ 주제 풀이 부족해 ${pool.length}건만 배정했습니다`);

// 마지막 예약일 다음 평일부터 하루 PER_DAY 건씩. 주말은 건너뛴다(2026-10-12).
const lastAt = queue.reduce((m, q) => (q.publishAt > m ? q.publishAt : m), TODAY);
const isWeekend = (iso) => [0, 6].includes(new Date(`${iso}T00:00:00Z`).getUTCDay());
const nextWeekday = (iso) => { let d = addDays(iso, 1); while (isWeekend(d)) d = addDays(d, 1); return d; };
let day = lastAt;
let slots = 0;
pool.forEach((t) => {
  if (slots === 0 || slots >= PER_DAY) { day = nextWeekday(day); slots = 0; }
  slots += 1;
  t.date = day;
});

fs.writeFileSync(LOCK, stamp());
log(`${pool.length}편 보충 시작 → ${pool[0].date} ~ ${pool[pool.length - 1].date}`);

const titleList = () => readJson(postsPath).concat(readJson(queuePath))
  .map((p) => `- ${p.title}`).join('\n');

function prompt(batch, note) {
  const rows = batch.map((t) => `- slug: ${t.slug} / 주제: ${t.topic} / 분류: ${t.category} / 발행일: ${t.date}`
    + (t.hub ? ` / 분야허브: /practice/${t.hub}/` : ' / 분야허브: 없음')).join('\n');

  return `너는 법률사무소 위드윤(서울 서초구 서초대로 270, 윤성호 변호사)의 법률칼럼 초안을 쓴다.
지금 예약분이 없어 ${batch.length}편을 새로 써야 한다.

## 반드시 먼저 읽을 것
1. content/drafts/sex-crime-first-summons-preparation.json — 초안 형식과 문체의 기준
2. scripts/author/render-article.mjs 의 맨 위 주석 — 지켜야 할 컴플라이언스 규칙

## 이번에 쓸 초안 (각 줄이 파일 하나: content/drafts/<slug>.json)
${rows}

## 초안 JSON 필드
slug, category, crumb, date, title, description, keywords[], tldr[], sections[], faqs[], quote[], hub, related[], cta

## 제목 규칙 — 괄호 안의 검색어를 붙여 쓴다
주제 끝 괄호에 \`(음주운전벌금 16,030회)\` 처럼 적힌 말이 **검색어**다.
- 그 말을 **띄어쓰기 없이 그대로** 제목에 넣는다.
  "음주운전 벌금" 처럼 띄우면 "음주운전벌금" 으로 검색한 사람에게 걸리지 않는다.
  띄어쓰기 하나로 글 한 편이 통째로 헛돈다.
- 검색어를 제목 앞머리에 두고, 뒤에 그 글에서 실제로 답하는 말을 붙인다.
    좋은 예: "음주운전벌금, 같은 수치인데 금액이 갈리는 이유"
    나쁜 예: "음주운전 벌금 기준 안내"
- 괄호 안 숫자(검색량)는 제목·본문에 쓰지 않는다. 내부 메모다.
- 검색어가 여럿이면 **가장 큰 하나만** 제목에 쓰고 나머지는 본문 소제목에 흩는다.

## 통과해야 하는 기준 (scripts/author/verify.mjs 가 검사한다)
- 본문 1800자 이상
- sections 5개 이상. 각 section 은 { label, title, blocks[] }
  label 은 대문자 영문 한 단어(OVERVIEW, SCHEDULE, EVIDENCE, CONTACT, CONSULTATION, AREA 등)
- blocks 는 문자열(문단) 또는 { type: 'info'|'table'|'list'|'dialog'|'quote', ... }
  table 은 { type:'table', rows:[[머리말,내용], ...] }, list 는 { type:'list', items:[...] }
  dialog 는 { type:'dialog', title, lines:[...] }, info 는 { type:'info', text }
- quote 가 아닌 블록(표·목록·강조)이 3개 이상
- faqs 4개 이상 [{ q, a }]
- tldr 3줄 이상
- description 45~160자
- 마지막 섹션은 서초 지역 안내로 만들고 관할을 표에 담는다:
  서초경찰서·방배경찰서 / 서울중앙지방검찰청 / 서울중앙지방법원 / 서울가정법원(가사 사건)
  마지막 행에 "법률사무소 위드윤 · 서울 서초구 서초대로 270 · 010-9491-1567" 을 넣는다
- hub 가 있으면 { href: '/practice/<분야>/', badge: '<분야> 안내', label: '...' } 로 넣고, 없으면 hub 를 생략한다
- related 는 넣지 마라(존재하지 않는 주소를 걸면 점검에서 막힌다)
- cta 는 { title, sub } 한 쌍

## 절대 금지 (렌더러가 검사해서 걸리면 파일이 만들어지지 않는다)
- "형사전문변호사", "성범죄전문변호사" 같은 전문 표기. 변협 전문분야 등록이 확인되지 않았다.
- 승소율·성공률·무죄율 같은 수치, "반드시 무죄", "100%", "무조건", "보장합니다"

## 문체
- 담담한 정보 제공체. 짧은 문장. 과장·감탄사·이모지 금지.
- 실제 사건·실명·판결번호 금지. dialog 는 가상의 상담 예시로 쓴다.
- 조문은 확실한 것만 인용한다. 확실하지 않으면 조문 번호를 쓰지 말고 내용만 설명한다.
- 다른 글과 같은 문장을 쓰지 않는다. 아래 기존 제목과 주제·표현이 겹치지 않게 한다.

## 기존 글 제목
${titleList()}
${note ? `\n## 직전 시도에서 걸린 문제 — 이번에는 반드시 고쳐라\n${note}\n` : ''}
## 하지 말 것
- render-article.mjs, enqueue.mjs, git 등 명령을 실행하지 마라. 초안 JSON 만 쓰면 된다.
- 기존 content/drafts 파일을 수정하지 마라.

다 쓰면 만든 파일명만 한 줄씩 출력하고 끝내라.`;
}

const removeBatch = (batch) => batch.forEach((t) => {
  for (const p of [path.join(DRAFTS, `${t.slug}.json`), path.join(BLOG, `${t.slug}.html`)]) {
    try { fs.rmSync(p); } catch { }
  }
});

const sleep = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { } };

/**
 * claude 호출. 실패하면 이유를 남기고 쉬었다가 다시 부른다.
 * 호출 실패와 "쓴 내용이 기준에 못 미친 것" 은 다른 문제인데, 예전에는 둘을 같이 세어서
 * 일시적인 호출 실패가 재작성 기회를 다 태우고 배치를 버리게 만들었다.
 */
function runClaude(text) {
  for (let t = 1; t <= 3; t += 1) {
    const res = spawnSync(CLAUDE, [
      '-p', text,
      '--permission-mode', 'acceptEdits',
      '--allowedTools', 'Read,Write,Glob,Grep',
    ], { cwd: ROOT, encoding: 'utf8', timeout: BATCH_TIMEOUT, maxBuffer: 64 * 1024 * 1024, windowsHide: true });

    if (!res.error && res.status === 0) return res;
    const why = String(res.stderr || res.stdout || res.error?.message || '').trim().slice(-400);
    log(`  !! claude 호출 실패 (${res.status ?? 'error'}) ${t}/3 — ${why || '출력 없음'}`);
    if (t < 3) { log('  60초 쉬었다가 다시 부릅니다'); sleep(60000); }
  }
  return null;
}

const written = [];
for (let i = 0; i < pool.length; i += PER_DAY) {
  const batch = pool.slice(i, i + PER_DAY);
  const label = `${batch[0].date} (${batch.map((t) => t.slug).join(', ')})`;
  let note = '';
  let ok = false;

  for (let attempt = 0; attempt <= RETRY; attempt += 1) {
    if (attempt) log(`  재작성 ${attempt}회차 — ${label}`);
    removeBatch(batch);

    const res = runClaude(prompt(batch, note));
    if (!res) {
      removeBatch(batch);
      try { node([path.join(HERE, 'render-article.mjs'), '--all']); } catch { }
      fail('claude 를 세 번 불렀지만 모두 실패했습니다 (사용량 제한이나 네트워크 문제로 보입니다)',
        `여기까지 ${written.length}편은 정상 반영됐습니다. 잠시 뒤 다시 실행하면 이어서 채웁니다.`);
    }

    // 초안이 다 만들어졌는지, 날짜가 지정대로인지 먼저 본다
    const miss = [];
    for (const t of batch) {
      const f = path.join(DRAFTS, `${t.slug}.json`);
      if (!fs.existsSync(f)) { miss.push(`${t.slug}.json 없음`); continue; }
      try {
        const d = readJson(f);
        if (d.date !== t.date) miss.push(`${t.slug} date 가 ${d.date} (기대 ${t.date})`);
        if (d.slug !== t.slug) miss.push(`${t.slug} slug 불일치`);

        // 주제 끝 괄호의 검색어가 제목에 붙여 쓰기로 들어갔는지 본다.
        //
        // "음주운전 벌금" 처럼 띄우면 "음주운전벌금"(월 16,030회) 검색에 안 걸린다.
        // 10/14 에 넣은 주제 일곱이 전부 띄어 쓴 제목으로 나가 헛돌았다(2026-10-25 확인).
        // 괄호 안에는 '검색어 1,234회' 형태가 ' · ' 로 여러 개 올 수 있다.
        const m = String(t.topic).match(/\(([^)]*회)\)\s*$/);
        if (m) {
          const kws = m[1].split('·').map((x) => x.trim().replace(/\s*[\d,]+회$/, '').trim()).filter(Boolean);
          if (kws.length && !kws.some((k) => String(d.title).includes(k))) {
            miss.push(`${t.slug} 제목에 검색어가 붙여 쓰기로 없습니다 (${kws.join(' / ')} 중 하나) — 현재: ${d.title}`);
          }
        }
      } catch (e) { miss.push(`${t.slug}.json JSON 오류: ${e.message}`); }
    }
    if (miss.length) { note = miss.join('\n'); log('  !! ' + miss.join(' / ')); continue; }

    // 렌더링 → 주소 정규화 → 점검
    try {
      makeCards();
      node([path.join(HERE, 'render-article.mjs'), '--all']);
      node([path.join(HERE, 'normalize-urls.mjs')]);
      node([path.join(HERE, 'verify.mjs')]);
    } catch (e) {
      note = (String(e.stdout || '') + String(e.stderr || '')).slice(-1500);
      log('  !! 렌더링/점검 실패');
      log(note.slice(-400));
      continue;
    }

    ok = true;
    break;
  }

  if (!ok) {
    removeBatch(batch);
    try { node([path.join(HERE, 'render-article.mjs'), '--all']); } catch { }
    fail(`${label} 배치를 ${RETRY + 1}회 시도했지만 통과하지 못했습니다`,
      `여기까지 ${written.length}편은 정상 반영됐습니다. 다시 실행하면 이어서 채웁니다.`);
  }

  // 큐에 적재
  try { node([path.join(HERE, 'enqueue.mjs')]); }
  catch (e) { fail('enqueue 실패', String(e.stdout || e.message)); }

  written.push(...batch);
  // 오래 도는 실행이 "멈춘 잠금"으로 오인되지 않도록 배치마다 잠금 시각을 갱신한다
  try { fs.writeFileSync(LOCK, stamp()); } catch { }
  log(`  통과 ${label} — 누적 ${written.length}/${pool.length}`);
}

queue = readJson(queuePath);
log(`─── 보충 완료 · ${written.length}편 추가 (대기 ${queue.length}편, ${pool[pool.length - 1].date} 까지) ───`);
written.forEach((t) => log(`   ${t.date}  ${t.slug}`));

if (GIT && written.length) gitPush(written.length);

try { if (fs.existsSync(DESK)) fs.rmSync(DESK); } catch { }
unlock();
