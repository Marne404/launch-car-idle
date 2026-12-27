// Anonymous play stats of Launch Car Idle (ByteBrew, CrazyGames' analytics
// partner; bytebrew.js = npm bytebrew-web-sdk 1.0.1, MIT, unchanged).
// It runs next to the game, not inside it: so it also sees the loading, a
// game that hangs or crashes, and the moment a player leaves. The game
// (scripts/game/telemetry.gd) adds its own events and tells once a second
// what is going on (ctx). Every event and what it answers: ANALYTICS.md.
//
// Sends only when: both keys below are set, the CrazyGames SDK says it runs
// on crazygames.com, and the player has not switched the stats off. On our own
// test addresses (localhost, LAN, tailnet) nothing goes to ByteBrew either:
// there every event goes to the test server (tools/serve.py prints it and
// keeps it in build/tm_log.jsonl), to see what a real device sends.
// Names and values: letters, digits and "_" only (ByteBrew drops the rest).
window.LCStats = (function () {
	// ByteBrew dashboard > the game > Game Settings > Web app keys
	const APP_ID = 'Q1i7Ht_Jq';
	const APP_KEY = 'EoT1VJCYwdi/93TcFFsYntcnNgM6wnbLN73PcwGEfxDGLX/8O+vsH1OVLsrKCzvW';

	const LIVE = 'lc_live'; // the running session's last sign of life
	const BYE = 'lc_bye'; // the last session that ended with a goodbye (its start time)
	const WHO = 'lc_who'; // visits, first and last day
	const ALIVE = [10, 30, 60, 120, 180, 300, 420, 600, 900, 1200, 1800, 2700, 3600, 5400, 7200];
	const MAX_ERRORS = 8;
	const local = (() => {
		const h = location.hostname;
		return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || /^(10|192\.168)\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h) || /\.ts\.net$/.test(h);
	})();
	const t0 = Date.now();
	let sdk = null;
	let version = '';
	let bb = null;
	let state = (APP_ID && APP_KEY) || local ? 'wait' : 'off'; // wait (for the SDK: events queue up), loading (ByteBrew's script), on, echo (to our test server), off
	let queue = [];
	let ctx = {}; // what the game said last
	let phase = 'page'; // page, sdk, engine, files, ready
	let dev = 'desktop';
	let active = 0; // s the page was visible
	let aliveAt = 0;
	let hiddenAt = 0;
	let hiddenSent = 0;
	let left = false;
	let lost = false; // the WebGL context is gone
	let lastTick = Date.now();
	let errors = {};
	let errorCount = 0;
	let who = { n: 0, first: 0, last: 0 };
	let crashed = null; // the last session, when it ended without a goodbye
	let configs = null; // ByteBrew's remote configs (A/B tests): key -> text, once there
	let groups = {}; // the test groups among them ("ab", "ab_...")

	const safe = (fn, fb) => { try { return fn(); } catch (e) { return fb; } };
	const get = (k) => safe(() => JSON.parse(localStorage.getItem(k) || 'null'), null);
	// (read at once: the page writes its own sign of life while the SDK still
	// loads - that took the last session's place and looked like a crash)
	const before = get(LIVE);
	const put = (k, v) => safe(() => localStorage.setItem(k, JSON.stringify(v)));
	const clean = (v, max) => {
		if (v === true) return '1';
		if (v === false) return '0';
		if (typeof v === 'number') return String(Math.round(v)); // (a minus stays)
		return String(v).replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+(?=.)|_+$/g, '').slice(0, max || 60);
	};
	// seconds as a sortable bucket
	const bucket = (s) => {
		const steps = [[10, '00_0_10s'], [30, '01_10_30s'], [60, '02_30_60s'], [120, '03_1_2m'], [300, '04_2_5m'], [600, '05_5_10m'],
			[1200, '06_10_20m'], [1800, '07_20_30m'], [3600, '08_30_60m'], [1e12, '09_60m_up']];
		return steps.find((x) => s < x[0])[1];
	};
	const days = (from, to) => Math.max(0, Math.floor((to - from) / 86400000));
	const num = (k) => Number(ctx[k]) || 0;
	const heap = () => safe(() => Math.round(performance.memory.usedJSHeapSize / 1048576), 0) || 0;

	// --- sending ---------------------------------------------------------------
	// On every event: the device, a first visit or not, seconds since the
	// page opened (and as a bucket), so that everything can be split by them.
	function send(name, params) {
		if (state === 'off') return;
		const p = { dev, new: who.n <= 1 ? '1' : '0', sec: clean((Date.now() - t0) / 1000), at: bucket((Date.now() - t0) / 1000), ver: clean(version) };
		Object.assign(p, groups); // (every event split by the A/B test groups)
		for (const k in params || {}) p[clean(k)] = clean(params[k]);
		if (state === 'on') safe(() => bb.newCustomEvent(clean(name), p));
		else if (state === 'echo') echo(clean(name), p);
		else if (queue.length < 200) queue.push([clean(name), p]);
	}

	function echo(name, p) {
		safe(() => fetch('__tm', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ n: name, p, t: Date.now() }) }).catch(() => {}));
	}

	function live() { return safe(() => sdk.environment, '') === 'crazygames'; }
	function keys() { return (APP_ID !== '' && APP_KEY !== '') || (local && !live()); }
	function allowed() { return safe(() => window.CGBridge.dataGet('stats_ok'), null) !== '0'; }

	function start() {
		if (local && !live() && allowed()) {
			state = 'echo';
			queue.splice(0).forEach(([n, p]) => echo(n, p));
			if (!configs) testConfigs();
			return;
		}
		if (!keys() || !allowed() || !sdk || !live()) {
			state = 'off';
			queue = [];
			return;
		}
		if (bb) {
			state = 'on';
			safe(() => bb.restartTracking());
			return;
		}
		if (state === 'loading' || state === 'on') return;
		state = 'loading';
		const s = document.createElement('script');
		s.src = 'bytebrew.js';
		s.async = true;
		s.onload = () => {
			try {
				const B = (window.ByteBrewSDK && window.ByteBrewSDK.ByteBrew) || window.ByteBrew;
				B.initializeByteBrew(APP_ID, APP_KEY, version);
				bb = B;
				flush(0);
			} catch (e) {
				state = 'off';
				queue = [];
			}
		};
		s.onerror = () => { state = 'off'; queue = []; };
		document.head.appendChild(s);
	}

	// (ByteBrew takes events only once its own first request came back)
	function flush(tries) {
		if (state !== 'loading') return;
		if (!safe(() => bb.isByteBrewInitialized(), false) && tries < 60) {
			setTimeout(() => flush(tries + 1), 250);
			return;
		}
		state = 'on';
		queue.splice(0).forEach(([n, p]) => safe(() => bb.newCustomEvent(n, p)));
		loadConfigs();
	}

	// Remote configs (ByteBrew: Remote Configs and A/B tests): asked once,
	// a moment after the start (ByteBrew: no repeated calls). The game reads
	// them through configs() once configReady() says so.
	function loadConfigs() {
		setTimeout(() => safe(() => bb.loadRemoteConfigs((cfg) => {
			// (ByteBrew hands over a Map: Object.assign would copy nothing of it)
			const all = {};
			if (cfg instanceof Map) cfg.forEach((v, k) => { all[k] = v; });
			else if (cfg && typeof cfg === 'object') Object.assign(all, cfg);
			setConfigs(all);
		})), 1500);
	}

	function setConfigs(all) {
		configs = {};
		for (const k in all) if (all[k] !== null && all[k] !== undefined && all[k] !== '') configs[k] = String(all[k]);
		setGroups(configs);
	}

	function setGroups(all) {
		groups = {};
		for (const k in all) if (/^ab(_[a-z0-9_]+)?$/i.test(k)) groups[clean(k.toLowerCase(), 30)] = clean(all[k], 30);
	}

	// Our test addresses have no dashboard: /dbg/?rc=chain-on:0,ab_chain:off
	// plays a test group (",": the next key).
	function testConfigs() {
		const q = safe(() => new URLSearchParams(location.search).get('rc'), null);
		const all = {};
		(q || '').split(',').forEach((x) => { const i = x.indexOf(':'); if (i > 0) all[x.slice(0, i)] = x.slice(i + 1); });
		setTimeout(() => setConfigs(all), 500);
	}

	// --- the session ------------------------------------------------------------
	// What is going on, on leaving, crashing and on every sign of life.
	function snapshot() {
		return {
			phase, play: bucket(num('play')), play_sec: num('play'), step: ctx.step || '00_none', last: ctx.last || 'none', win: ctx.win || 'none',
			place: ctx.place || 'none', car: num('car'), runs: num('runs'), run_sec: num('run_sec'), dist: num('dist'), best: num('best'), idle: num('idle'), fps: num('fps'),
			launches: num('launches'), buys: num('buys'), nope: num('nope'), offers: num('offers'), taken: num('taken'), act: bucket(active), act_sec: active,
			boss: ctx.boss ? 1 : 0, boss_tries: num('boss_tries'), boss_gate: num('boss_gate'), no_record: num('no_record'), no_buy: num('no_buy'), crashes: num('crashes'), last_end: ctx.last_end || 'none', last_pct: num('last_pct'),
			money_e: num('money_e'), earned_e: num('earned_e'), spent_e: num('spent_e'), tree_pct: num('tree_pct'), minutes: num('minutes'),
			t_park: num('t_park'), t_run: num('t_run'), t_done: num('t_done'), t_tree: num('t_tree'), t_window: num('t_window'), t_ad: num('t_ad'), t_idle: num('t_idle'),
			ads_seen: num('ads_seen'), missed: num('missed'), picked: num('picked'), auto: num('auto'), input: ctx.input || 'none',
		};
	}

	// The likeliest reason why somebody leaves here, the most telling first.
	function why() {
		if (lost) return 'graphics_lost';
		if (phase !== 'ready') return 'loading';
		if (num('ad')) return 'in_ad';
		if (ctx.ad_ago !== undefined && num('ad_ago') < 15) return 'after_ad';
		if (!num('launches') && (ctx.step || '') < '03') return 'never_launched';
		if (ctx.boss) return ctx.place === 'hell_run' ? 'boss_run' : ctx.place === 'hell_done' ? 'boss_lost' : 'boss_start';
		if (ctx.win && ctx.win !== 'none') return 'window_' + ctx.win;
		if (num('fps') > 0 && num('fps') < 20) return 'lag';
		if (ctx.car_ago !== undefined && num('car_ago') < 90) return 'after_new_car';
		if (num('idle') > 60) return num('auto') ? 'auto_alone' : 'idle';
		if (num('crashes') >= 3) return 'crash_row';
		if (num('no_record') >= 8) return 'no_record_row';
		if (num('no_buy') >= 5) return 'nothing_to_buy';
		if (ctx.place === 'run') return 'in_run';
		if (ctx.place === 'done') return 'after_run';
		return 'playing';
	}

	function portrait() {
		return safe(() => window.matchMedia('(orientation: portrait) and (pointer: coarse)').matches, false);
	}

	function leave(how) {
		send('leave', Object.assign({ how, why: why() }, snapshot()));
	}

	function beat(end) {
		put(LIVE, Object.assign(snapshot(), { t: Date.now(), t0, ver: version, dev, why: why(), hid: document.hidden ? 1 : 0, heap: heap(), end: end ? 1 : 0 }));
	}

	// A session whose record was never closed while no tab holds its lock:
	// the page died (a crash, the phone took its memory). A page that just
	// crashed may hold its lock for some seconds more, and another tab may
	// still be playing: then it is decided when the lock gets free.
	function lastSession() {
		const r = before;
		const check = () => { if (r && r.t && !r.end && get(BYE) !== r.t0) crashed = r; };
		if (!(navigator.locks && navigator.locks.request)) { check(); beat(false); return Promise.resolve(); }
		let free = false;
		const mine = () => {
			safe(() => navigator.locks.request(LIVE, () => {
				if (!free) { check(); reportCrash(); }
				return new Promise(() => {}); // (held as long as this page lives)
			}));
			beat(false);
		};
		return Promise.race([
			navigator.locks.request(LIVE, { ifAvailable: true }, (lock) => { if (lock) { free = true; check(); } }).then(mine),
			new Promise((ok) => setTimeout(ok, 500)),
		]).catch(() => {});
	}

	function reportCrash() {
		if (!crashed) return;
		const r = crashed;
		crashed = null;
		const p = { type: r.hid ? 'background' : 'visible', ago_min: (Date.now() - r.t) / 60000, sec: (r.t - r.t0) / 1000, at: bucket((r.t - r.t0) / 1000) };
		for (const k in r) if (!['t', 't0', 'end', 'hid', 'dev', 'act', 'act_sec'].includes(k)) p[k] = r[k];
		send('crash', p);
	}

	function error(kind, msg) {
		const m = clean(msg, 90) || 'unknown';
		const key = kind + m.slice(0, 50);
		errors[key] = (errors[key] || 0) + 1;
		if (errors[key] > 1 || errorCount >= MAX_ERRORS) return;
		errorCount += 1;
		send('error', { kind, msg: m, phase, car: num('car'), place: ctx.place || 'none', last: ctx.last || 'none', play: bucket(num('play')) });
	}

	// --- watching ----------------------------------------------------------------
	window.addEventListener('error', (e) => {
		if (e.message) error('js', e.message + ' ' + String(e.filename || '').split('/').pop() + ' ' + (e.lineno || ''));
		else if (e.target && e.target.src) error('file', String(e.target.src).split('/').pop());
	}, true);
	window.addEventListener('unhandledrejection', (e) => error('promise', (e.reason && e.reason.message) || e.reason));
	document.addEventListener('webglcontextlost', () => {
		lost = true;
		send('gfx_lost', snapshot());
		beat(false);
	}, true);
	document.addEventListener('visibilitychange', () => {
		if (left) return; // (comes once more after pagehide: the session is closed already)
		if (document.hidden) {
			hiddenAt = Date.now();
			beat(false);
			// (phones often never say goodbye: hiding is the last sure moment)
			if (Date.now() - hiddenSent > 60000) {
				hiddenSent = Date.now();
				leave('hidden');
			}
		} else if (hiddenAt) {
			send('back', { away: bucket((Date.now() - hiddenAt) / 1000), away_sec: (Date.now() - hiddenAt) / 1000 });
			hiddenAt = 0;
			lastTick = Date.now();
			beat(false);
		}
	});
	// (ByteBrew's SDK ends its session on beforeunload and takes nothing after
	// that: this listener is there first. A frame that the site takes away,
	// and iPhones, only get pagehide.)
	const bye = () => {
		if (left) return;
		left = true;
		leave(hiddenAt ? 'closed_hidden' : 'closed');
		beat(true);
		put(BYE, t0);
	};
	window.addEventListener('beforeunload', () => {
		bye();
		setTimeout(() => { left = false; }, 5000); // (still here: it was no goodbye)
	});
	window.addEventListener('pagehide', bye);
	window.addEventListener('pageshow', (e) => { if (e.persisted) { left = false; beat(false); } });
	setInterval(() => {
		const now = Date.now();
		const gap = now - lastTick;
		lastTick = now;
		if (document.hidden || left) return;
		// (the page stood still although it was visible: the game hangs)
		if (gap > 4000 && phase === 'ready') send('hang', { len: bucket(gap / 1000), len_sec: gap / 1000, car: num('car'), place: ctx.place || 'none', last: ctx.last || 'none' });
		active += Math.min(gap, 2000) / 1000;
		while (aliveAt < ALIVE.length && active >= ALIVE[aliveAt]) {
			const s = ALIVE[aliveAt];
			const id = String(aliveAt).padStart(2, '0') + '_' + (s < 60 ? s + 's' : s / 60 + 'm');
			aliveAt += 1;
			send('alive', Object.assign({ id, heap: heap() }, snapshot()));
		}
		if (Math.floor(active) % 5 === 0) beat(false);
	}, 1000);

	// The game plays upright and sideways: which way, and who turns the phone.
	let turns = 0;
	function watchRotate() {
		let was = portrait();
		setInterval(() => {
			if (portrait() === was || turns >= 6) return;
			was = portrait();
			turns += 1;
			send('rotate', { id: was ? 'to_portrait' : 'to_landscape', n: turns, place: ctx.place || 'none' });
		}, 1000);
	}

	// --- for the page and the game -------------------------------------------------
	return {
		// The SDK is there (or not: then nothing is ever sent).
		async init(theSdk, ver) {
			sdk = theSdk;
			version = ver;
			if (!keys()) return;
			dev = safe(() => window.CGBridge.deviceType(), 'desktop');
			const w = get(WHO) || { n: 0, first: Date.now(), last: 0 };
			who = { n: w.n + 1, first: w.first, last: w.last };
			put(WHO, { n: who.n, first: who.first, last: Date.now() });
			const last = lastSession(); // (reads the old record before load() writes a new one)
			this.load('sdk');
			await last;
			start();
			const nav = navigator;
			const sys = safe(() => sdk.user.systemInfo, null) || {};
			send('visit', {
				n: who.n > 20 ? '20_up' : String(who.n).padStart(2, '0'), days: days(who.first, Date.now()), since: who.last ? days(who.last, Date.now()) : 'first',
				os: safe(() => sys.os.name, '') || 'unknown', browser: safe(() => sys.browser.name, '') || 'unknown', lang: (nav.language || 'xx').slice(0, 2),
				orient: innerHeight > innerWidth ? 'portrait' : 'landscape', size: innerWidth < 700 ? '1_small' : innerWidth < 1100 ? '2_medium' : '3_large', dpr: Math.round((window.devicePixelRatio || 1) * 10),
				cores: nav.hardwareConcurrency || 0, ram: nav.deviceMemory || 0, net: safe(() => nav.connection.effectiveType, '') || 'unknown',
			});
			reportCrash();
			watchRotate();
			// a CrazyGames account or a guest (no name, no id - only which)
			safe(() => sdk.user.getUser().then((u) => send('account', { id: u ? 'user' : 'guest', avail: sdk.user.isUserAccountAvailable ? 1 : 0 }))
				.catch(() => send('account', { id: 'unknown' })));
		},
		// A step of the loading is reached: sdk, engine, files, ready.
		load(id) {
			const order = ['page', 'sdk', 'engine', 'files', 'ready'];
			if (order.indexOf(id) <= order.indexOf(phase)) return;
			phase = id;
			send('load', { id: order.indexOf(id) + '_' + id, ms: Date.now() - t0, orient: portrait() ? 'portrait' : 'landscape' });
			beat(false);
		},
		fail(msg) { error('start', msg); },
		// Godot's own error lines (script errors too)
		engineError(line) { if (/ERROR/.test(line)) error('godot', line.replace(/^.*?ERROR:\s*/, '')); },
		event(name, json) { send(name, safe(() => JSON.parse(json), {}) || {}); },
		ctx(json) { ctx = safe(() => JSON.parse(json), ctx) || ctx; },
		// remote configs: there yet, and all of them as JSON
		configReady() { return configs !== null; },
		configs() { return JSON.stringify(configs || {}); },
		// the groups of the last visit, until this one's are there
		groups(json) { if (configs === null) setGroups(safe(() => JSON.parse(json), {}) || {}); },
		// Stats exist at all (the settings show the switch and the notice)
		offered: keys,
		allowed,
		allow(on) {
			window.CGBridge.dataSet('stats_ok', on ? '1' : '0');
			if (on) { start(); return; }
			state = 'off';
			queue = [];
			safe(() => bb && bb.stopTracking());
		},
	};
})();
