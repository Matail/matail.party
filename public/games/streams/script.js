// STREAMS 클라이언트. 덱은 서버에만 있고, 서버가 카드를 한 장씩 준다.
// 상대는 고르지 않는다 — 늘 자동 매칭(서버가 내 레이팅에 가장 가까운 AI 단계를 고름)으로 시작한다.
const LEVELS = [
	{ level: 1, name: '입문' },
	{ level: 2, name: '보통' },
	{ level: 3, name: '숙련' },
	{ level: 4, name: '고수' },
	{ level: 5, name: '마스터' },
];
const API = '/api/streams';
const $ = (id) => document.getElementById(id);

let game = null;      // { gameId, token(암호화된 게임 상태), level, levelName, card, turn }
let rating = null;    // { rating, games, provisional, suggestedLevel } — /rating, 판이 끝나면 /move 응답으로 갱신 (docs/streams-api.md "레이팅")
let myBoard, aiBoard, busy = false, cardShownAt = 0, lastAi = -1;

function playerId() {
	try {
		let id = localStorage.getItem('streams-player');
		if (!id) {
			id = crypto.randomUUID();
			localStorage.setItem('streams-player', id);
		}
		return id;
	} catch {
		return null;
	}
}

async function post(path, body) {
	const res = await fetch(API + path, {
		method: 'POST',
		headers: { 'content-type': 'application/json', 'x-streams-client': 'web/1' },
		body: JSON.stringify(body),
	});
	const data = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
	return data;
}

function renderBoard(el, board, mine) {
	el.innerHTML = '';
	board.forEach((v, i) => {
		const slot = document.createElement(mine ? 'button' : 'div');
		slot.className = 'slot' + (v ? ' filled' : '') + (!mine && i === lastAi ? ' last' : '');
		slot.textContent = v || '';
		if (mine) {
			slot.type = 'button';
			slot.disabled = !!v || busy || !game;
			slot.setAttribute('aria-label', v ? `${i + 1}번 칸: ${v}` : `${i + 1}번 칸에 놓기`);
			slot.addEventListener('click', () => place(i));
		}
		el.appendChild(slot);
	});
}

function render() {
	renderBoard($('my-board'), myBoard, true);
	renderBoard($('ai-board'), aiBoard, false);
	$('card').textContent = game && game.card ? game.card : '–';
	$('turn').textContent = `${Math.min(game ? game.turn + 1 : 1, 20)} / 20`;
	$('level-name').textContent = game ? game.levelName : '-';
}

async function start() {
	$('start-error').hidden = true;
	try {
		const g = await post('/start', { level: 'auto', playerId: playerId() });
		game = { ...g };
		myBoard = Array(20).fill(0);
		aiBoard = Array(20).fill(0);
		lastAi = -1;
		$('my-score').textContent = '0';
		$('ai-score').textContent = '0';
		$('start-screen').classList.add('hidden');
		$('end-screen').classList.add('hidden');
		render();
		cardShownAt = performance.now();
	} catch (e) {
		$('start-error').textContent = '게임을 시작하지 못했어요. 잠시 뒤 다시 눌러 주세요.';
		$('start-error').hidden = false;
	}
}

async function place(slot) {
	if (busy || !game || myBoard[slot]) return;
	busy = true;
	const card = game.card;
	myBoard[slot] = card;
	$('hint').textContent = 'AI가 생각하는 중…';
	render();
	try {
		const r = await post('/move', {
			token: game.token, slot,
			thinkMs: Math.round(performance.now() - cardShownAt),
		});
		game.token = r.token;   // 게임 상태는 서버가 암호화한 토큰으로 들고 다닌다
		aiBoard[r.aiSlot] = card;
		lastAi = r.aiSlot;
		game.turn = r.turn;
		$('my-score').textContent = r.playerScore;
		$('ai-score').textContent = r.aiScore;
		if (r.finished) {
			game.card = null;
			$('hint').textContent = '게임 끝';
			busy = false;
			render();
			finish(r.playerScore, r.aiScore, r.rating);
			return;
		}
		game.card = r.nextCard;
		$('hint').textContent = '내 보드의 빈칸을 눌러 놓으세요';
	} catch (e) {
		myBoard[slot] = 0;
		$('hint').textContent = '연결이 끊겼어요. 다시 눌러 주세요.';
	}
	busy = false;
	render();
	cardShownAt = performance.now();
}

function finish(me, ai, r) {
	$('result-title').textContent = me > ai ? '승리!' : me < ai ? '패배' : '무승부';
	$('final-score').textContent = `나 ${me}점 · AI(${game.levelName}) ${ai}점`;
	$('rating-result').hidden = !r;   // 반영되지 않은 판(레이팅 서버 오류 등)은 숨긴다
	if (r) {
		rating = r;
		countUp($('rating-value'), r.rating - r.delta, r.rating);
		$('rating-delta').textContent = r.delta > 0 ? `+${r.delta}` : r.delta < 0 ? `−${-r.delta}` : '±0';
		$('rating-delta').className = 'delta' + (r.delta > 0 ? ' up' : r.delta < 0 ? ' down' : '');
		$('rating-result-note').textContent = ratingNote(r);
		showRating();
	}
	$('again-btn').textContent = rating ? `한 판 더 · 상대 ${levelName(rating.suggestedLevel)}` : '한 판 더';
	$('end-screen').classList.remove('hidden');
}

// ── 레이팅 (점수 기반 Elo) ──
const levelName = (lv) => LEVELS.find((l) => l.level === lv).name;
const ratingNote = (r) => (r.provisional ? `배치 ${r.games}/10` : `${r.games}판`);

function showRating() {
	$('rating-line').hidden = false;
	$('my-rating').textContent = rating.rating;
	$('rating-note').textContent = ratingNote(rating);
	$('auto-sub').textContent = `지금 상대: ${levelName(rating.suggestedLevel)}`;
}

async function loadRating() {
	const id = playerId();
	if (!id) return;
	try {
		const r = await post('/rating', { playerId: id });
		if (rating) return;   // 그 사이 판이 끝나 /move 로 더 새 값을 받았다
		rating = r;
		showRating();
	} catch {
		// 레이팅을 못 읽으면 표시만 숨긴 채로 둔다. 자동 매칭은 서버가 보통으로 시작한다
	}
}

// ── 기록 코드: 다른 기기에서 같은 playerId 로 이어 두기 (docs/streams-api.md "기록 코드") ──
const CODE_ERRORS = {
	'invalid code': '코드 8자를 다시 확인해 주세요.',
	'code not found': '그런 코드가 없어요. 다시 확인해 주세요.',
	'too many requests': '너무 자주 시도했어요. 1분 뒤 다시 해 주세요.',
};

function codeStatus(text, error = false) {
	$('code-status').textContent = text;
	$('code-status').classList.toggle('error', error);
}

/** 펼칠 때 한 번 내 코드를 받는다 (없으면 서버가 만든다) */
async function showMyCode() {
	if (!$('code-box').open || $('my-code').dataset.code) return;
	const id = playerId();
	if (!id) return codeStatus('이 브라우저는 저장소를 쓸 수 없어 코드를 받을 수 없어요.', true);
	try {
		$('my-code').textContent = $('my-code').dataset.code = (await post('/player-code', { playerId: id })).code;
	} catch {
		codeStatus('코드를 받지 못했어요. 잠시 뒤 다시 열어 주세요.', true);
	}
}

/** 코드의 playerId 를 이 기기에 저장하고 레이팅을 다시 읽는다 */
async function loadByCode(e) {
	e.preventDefault();
	const code = $('code-input').value.trim();
	if (!code) return codeStatus('코드 8자를 적어 주세요.', true);
	codeStatus('불러오는 중…');
	try {
		const r = await post('/player-code/load', { code });
		if (r.playerId === playerId()) return codeStatus('지금 이 기기의 코드예요.');
		localStorage.setItem('streams-player', r.playerId);
		$('my-code').textContent = $('my-code').dataset.code = r.code;
		$('code-input').value = '';
		rating = null;
		$('rating-line').hidden = true;
		$('auto-sub').textContent = '레이팅에 맞는 AI와 둡니다';
		await loadRating();
		codeStatus(rating ? `불러왔어요 · 레이팅 ${rating.rating}` : '불러왔어요.');
	} catch (err) {
		codeStatus(CODE_ERRORS[err.message] ?? '불러오지 못했어요. 잠시 뒤 다시 해 주세요.', true);
	}
}

/** 바뀐 숫자를 짧게 세어 올린다 (ease-out-expo, 280ms). 움직임 줄이기 설정이면 바로 */
function countUp(el, from, to) {
	if (from === to || matchMedia('(prefers-reduced-motion: reduce)').matches) {
		el.textContent = to;
		return;
	}
	el.textContent = from;
	const t0 = performance.now(), dur = 280;
	const step = (t) => {
		const p = Math.min((t - t0) / dur, 1);
		el.textContent = Math.round(from + (to - from) * (p === 1 ? 1 : 1 - 2 ** (-10 * p)));
		if (p < 1) requestAnimationFrame(step);
	};
	requestAnimationFrame(step);
}

$('auto-btn').addEventListener('click', start);
$('again-btn').addEventListener('click', start);
$('level-btn').addEventListener('click', () => {
	$('end-screen').classList.add('hidden');
	$('start-screen').classList.remove('hidden');
});
$('code-box').addEventListener('toggle', showMyCode);
$('code-form').addEventListener('submit', loadByCode);

myBoard = Array(20).fill(0);
aiBoard = Array(20).fill(0);
render();
loadRating();
