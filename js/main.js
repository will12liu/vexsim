import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import RAPIER from '@dimforge/rapier3d-compat';
import { Field, TOGGLES, TOGGLE, IN, W, WALL, toField, clampVelocities } from './field.js';
import { ROBOTS, DEFAULT_ROBOT } from './robots.js';
import { AIRobot, STRATEGIES } from './ai.js';
import { Input } from './input.js';
import { HumanPlayers } from './human.js';
import { makeAuton } from './auton.js';
import { connectV5 } from './v5serial.js';
import { connectSwitchPad, hidSupported, watchPads } from './switchhid.js';
import { Net, snapshot, applySnapshot, smooth } from './net.js';

await RAPIER.init();
const $ = (id) => document.getElementById(id);
const DT = 1 / 120, AUTON_S = 15, DRIVER_S = 105, SKILLS_S = 60;
const LOOP_S = 0.02;      // opcontrol.cpp runs every 20 ms
const LATENCY_S = 0.025;  // controller -> VEXnet radio -> Brain

// ---- Scene ---------------------------------------------------------------------------
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
$('view').appendChild(renderer.domElement);
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x15181d);
scene.fog = new THREE.Fog(0x15181d, 7, 18);
scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;
scene.environmentIntensity = 0.6;
scene.add(new THREE.HemisphereLight(0xdfe8ff, 0x30343a, 0.85));
const sun = new THREE.DirectionalLight(0xfff6e8, 2.2);
sun.position.set(1.2, 4.5, 1.6);
sun.castShadow = true;
sun.shadow.mapSize.set(4096, 4096);
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.01;
Object.assign(sun.shadow.camera, { left: -2.2, right: 2.2, top: 2.2, bottom: -2.2, near: 0.5, far: 8 });
scene.add(sun);
const camera = new THREE.PerspectiveCamera(52, 1, 0.02, 50);
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0, 0, 0);
camera.position.copy(W(-120, -40, 90));
function resize() {
	const r = $('view').getBoundingClientRect();
	renderer.setSize(r.width, r.height);
	camera.aspect = r.width / r.height;
	camera.updateProjectionMatrix();
}
addEventListener('resize', resize);
resize();

// ---- World ---------------------------------------------------------------------------
const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
world.timestep = DT;
if (world.integrationParameters) Object.assign(world.integrationParameters, { numSolverIterations: 8, erp: 0.8, allowedLinearError: 0.0004, predictionDistance: 0.003 });
const field = new Field(RAPIER, world, scene);
// The robot you drive: picked on the title menu (robots.js), remembered on this device.
const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };
let robotId = ROBOTS[store.get('titanium.robot')] ? store.get('titanium.robot') : DEFAULT_ROBOT;
let robot = new ROBOTS[robotId].cls(RAPIER, world, scene, field);
const input = new Input();
const humans = new HumanPlayers(scene, field, (m) => toast(m));
const humanOpts = () => { humans.load = $('mHuman').value; humans.loader = $('mLoader').value; humans.unlimited = $('mLoads').value === 'unlimited'; };
for (const id of ['mHuman', 'mLoader', 'mLoads']) $(id).onchange = humanOpts;
// AI robots for 2v2: partner + two opponents. Built once, switched off outside 2v2.
const ais = [0, 1, 2].map(() => new AIRobot(RAPIER, world, scene, field, 'red', ''));
// Online (net.js): on the host, joiners' robots take AI slots (a.taken = that remote); on a joiner,
// netRobots are what the host sent, drawn only.
const remotes = [];   // host: { id, conn, robotId, name, c, robot, slot }
let netRobots = [];
const active = () => (sim.game === 'ai' ? [robot, ...ais.map((a) => (a.taken ? a.taken.robot : a))] : sim.game === 'net' ? netRobots : [robot]);

const sim = { game: 'free', menu: true, netTick: 0, mode: 'practice', clock: 0, auton: null, autonKind: null, autonT: 0, final: null, loopAcc: 0, hist: [] };
const sel = () => ({ color: $('alliance').value, side: $('side').value });

function toast(msg, sub) {
	const t = $('toast');
	t.innerHTML = msg + (sub ? `<small>${sub}</small>` : ''); t.classList.add('show');
	clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('show'), sub ? 2200 : 1200);
}
const hookFlash = (r) => { r.flash = (msg, sub) => { toast(msg, sub); input.rumble(msg === 'CLAW FIRST' || msg === 'INTAKE FIRST' ? 300 : msg === 'TIPPED OVER' ? 700 : 90); }; };
hookFlash(robot);
// Swap the robot: take the old one off the field (letting go of what it holds) and build the new one.
function setRobot(id) {
	if (!ROBOTS[id] || id === robotId) return;
	stopAuton();
	for (const p of robot.heldPieces()) if (p && field.has(p)) robot.releasePin(p, false);
	world.removeRigidBody(robot.body); scene.remove(robot.mesh);
	robotId = id; store.set('titanium.robot', id);
	robot = new ROBOTS[id].cls(RAPIER, world, scene, field);
	hookFlash(robot);
	window.sim.robot = robot;
	resetField();
	renderRobotPick();
	if (net.role === 'client') net.send({ t: 'hello', robot: id });
	renderLobby();
}
// Title menu robot carousel: the one you drive turns on the right.
const robotIds = Object.keys(ROBOTS);
function renderRobotPick() {
	const i = robotIds.indexOf(robotId), r = ROBOTS[robotId];
	$('rName').textContent = r.name; $('rSub').textContent = r.sub;
	$('rIdx').textContent = `${i + 1}/${robotIds.length}`;
	$('rBar').style.width = `${((i + 1) / robotIds.length) * 100}%`;
}
const stepRobot = (d) => setRobot(robotIds[(robotIds.indexOf(robotId) + d + robotIds.length) % robotIds.length]);
$('rPrev').onclick = () => stepRobot(-1);
$('rNext').onclick = () => stepRobot(1);
function log(msg) {
	const el = $('log');
	el.textContent = (msg + '\n' + el.textContent).slice(0, 3000);
}

// Robot centred on the chosen Toggle, front (pucks / bumper) facing it, 0.7" off it (routine.cpp: WALL_Y = 0.7).
function placeAt(r, quad) {
	const t = TOGGLES.find((x) => x.quad === quad);
	const face = WALL - TOGGLE.inset - TOGGLE.face / (2 * Math.sqrt(3));
	const d = face - 0.7 - r.frontReach();
	r.place(-t.n[0] * d, -t.n[1] * d, (Math.atan2(-t.n[1], -t.n[0]) * 180) / Math.PI);
	r.loadPreload();
}
function placeAtStart() {
	robot.alliance = $('alliance').value;
	placeAt(robot, $('start').value);
	// The other three starts go to the AI robots (2v2 only).
	const others = ['red1', 'red2', 'blue1', 'blue2'].filter((q) => q !== $('start').value);
	const on = sim.game === 'ai';
	let opp = 0;
	for (const a of ais) if (a.taken && !remotes.includes(a.taken)) dropRobot(a.taken);   // left mid-match
	for (const m of remotes) if (m.robot && !on) { m.robot.body.setEnabled(false); m.robot.mesh.visible = false; }
	// Online joiners take slots in this order: an opponent, your partner, the other opponent.
	const order = [0, 1, 2].sort((i, j) => (others[i].slice(0, 3) === robot.alliance.slice(0, 3)) - (others[j].slice(0, 3) === robot.alliance.slice(0, 3)));
	[order[0], order[2], order[1]].forEach((slot, k) => { if (remotes[k]) remotes[k].slot = slot; });
	ais.forEach((a, i) => {
		const q = others[i];
		a.alliance = q.startsWith('red') ? 'red' : 'blue';
		const rm = on && remotes.find((r) => r.slot === i);
		a.taken = rm || null;
		if (rm) {
			a.body.setEnabled(false); a.mesh.visible = false; a.place(200 + i * 40, 200, 0);
			if (!rm.robot) rm.robot = new ROBOTS[rm.robotId].cls(RAPIER, world, scene, field);
			rm.robot.alliance = a.alliance; rm.robot.body.setEnabled(true); rm.robot.mesh.visible = true;
			placeAt(rm.robot, q);
			return;
		}
		const partner = a.alliance === robot.alliance;
		let st = $(partner ? 'mStratP' : opp++ ? 'mStratO2' : 'mStratO1').value;
		if (st === 'auto') { const keys = Object.keys(STRATEGIES); st = keys[Math.floor(Math.random() * keys.length)]; }
		a.setStrategy(st);
		a.label = (partner ? 'AI partner' : 'AI opponent') + ' · ' + STRATEGIES[a.strategy].name + ' · ' + q.replace('red', 'R').replace('blue', 'B');
		a.skill = +$('mSkill').value;
		a.body.setEnabled(on); a.mesh.visible = on;
		if (on) placeAt(a, q);
		else a.place(200 + i * 40, 200, 0);   // parked far away
		a.paint?.();
	});
	humans.opponents = on;
}

function resetField() {
	stopAuton();
	for (const r of [robot, ...ais, ...remotes.map((m) => m.robot).filter(Boolean)]) r.hopper = r.claw = r.clawExtraPiece = null;
	field.reset();
	placeAtStart();
	sim.final = null; sim.hist = [];
}

// kind: 'match' (the 15 s autonomous period), 'practice' (D-pad Down: 15 s cutoff), 'macro' (B + Y).
function startAuton(kind) {
	const a = makeAuton(robot, sel(), log);
	try { a.compile($('routine').value); }
	catch (e) { log('Routine error: ' + e.message); return false; }
	sim.auton = a; sim.autonKind = kind; sim.autonT = 0;
	robot.mechStopAll();
	input.rumble(80);
	log(`--- auton ${kind} (${sel().color} ${sel().side}${sel().color === 'blue' ? ', blue swaps the path' : ''}) ---`);
	return true;
}
function stopAuton(reason) {
	if (!sim.auton) return;
	const a = sim.auton;
	a.stop(); a.finish();
	if (sim.autonKind !== 'match') robot.afterAutonTest();
	log(`--- auton ${reason || 'end'}: last step "${a.lastStep}" at ${(a.lastStepMs / 1000).toFixed(1)}s ---`);
	sim.auton = null; sim.autonKind = null;
}

function startMatch() {
	if (sim.game === 'free') sim.game = 'solo';
	resetField();
	sim.mode = 'auton'; sim.clock = AUTON_S;
	startAuton('match');
}
// Drive Skills: the same field and start as a match, but just you driving for one minute (no auton).
function startSkills() {
	resetField();
	sim.mode = 'driver'; sim.clock = SKILLS_S;
}
function practice() { stopAuton(); sim.mode = 'practice'; sim.final = null; }

// ---- Title menu ----------------------------------------------------------------------
function startGame(game) {
	humanOpts();
	sim.game = game; sim.menu = false; $('menu').hidden = true; document.body.classList.remove('menu-open');
	$('start').value = $('mStart').value;
	$('alliance').value = $('start').value.startsWith('red') ? 'red' : 'blue';
	if (game === 'free') { resetField(); practice(); } else if (game === 'skills') startSkills(); else startMatch();
	toast({ free: 'FREE DRIVE', solo: 'SOLO MATCH', ai: '2v2 vs AI', skills: 'DRIVE SKILLS · 1:00' }[game], 'The view follows your robot · drag to look elsewhere · scroll to walk');
}
function showMenu() { stopAuton(); sim.menu = true; $('menu').hidden = false; document.body.classList.add('menu-open'); $('mStart').value = $('start').value; showSettings(false); markMenu(0); }
const menuItems = [...document.querySelectorAll('#mList .mi')];
let menuSel = 0;
function markMenu(i) {
	menuSel = (i + menuItems.length) % menuItems.length;
	menuItems.forEach((b, k) => b.classList.toggle('sel', k === menuSel));
	$('mDesc').textContent = menuItems[menuSel].dataset.desc;
}
// Settings / Online replace the list until Back.
function showPanel(id) {
	for (const k of ['mSettings', 'mOnline']) $(k).hidden = k !== id;
	$('mList').hidden = $('mDesc').hidden = !!id;
}
const showSettings = (on) => showPanel(on ? 'mSettings' : null);
const panelOpen = () => !$('mSettings').hidden || !$('mOnline').hidden;
function pickMenu(b) {
	document.activeElement?.blur?.();   // a focused button would take Enter again
	if (b.dataset.game) startGame(b.dataset.game);
	else if (b.dataset.act === 'settings') showPanel('mSettings');
	else if (b.dataset.act === 'online') showPanel('mOnline');
	else if (b.dataset.act === 'controls') showControls(true);
	else if (b.dataset.act === 'pad') connectSwitchPad(input, toast);
}
menuItems.forEach((b, i) => { b.onclick = () => pickMenu(b); b.onmouseenter = () => markMenu(i); });
document.querySelectorAll('#menu .back').forEach((b) => (b.onclick = () => showPanel(null)));
$('btnMenu').onclick = () => { $('btnMenu').blur(); showMenu(); };
addEventListener('keydown', (e) => {
	if (!sim.menu || !$('controls').hidden || e.target.closest?.('select, input')) return;
	const i = ['Digit1', 'Digit2', 'Digit3', 'Digit4'].indexOf(e.code);
	if (i >= 0) startGame(menuItems[i].dataset.game);
	if (e.code === 'Enter' && !panelOpen()) pickMenu(menuItems[menuSel]);
	// Arrows also reach menuPad as the D-pad, but a quick tap can fall between polls: act here and
	// mark it held so menuPad doesn't step twice.
	const dir = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' }[e.code];
	if (!dir) return;
	e.preventDefault();
	if (dir === 'left' || dir === 'right') { if (!e.repeat) stepRobot(dir === 'left' ? -1 : 1); }
	else if (!panelOpen()) markMenu(menuSel + (dir === 'up' ? -1 : 1));
	sim.menuPrev = { ...sim.menuPrev, [dir]: true };
});
markMenu(0);
// Controller on the menu: D-pad / stick up-down moves the highlight, left-right swaps robot, A (either layout) picks, B backs out of Settings.
function menuPad(c) {
	const p = sim.menuPrev || {};
	if (document.activeElement?.tagName === 'INPUT') { sim.menuPrev = {}; return; }   // typing a join code
	const up = c.Up || c.ly > 60, down = c.Down || c.ly < -60, left = c.Left || c.rx < -60, right = c.Right || c.rx > 60;
	const free = $('controls').hidden && !panelOpen();
	if (free && up && !p.up) markMenu(menuSel - 1);
	if (free && down && !p.down) markMenu(menuSel + 1);
	if (left && !p.left) stepRobot(-1);
	if (right && !p.right) stepRobot(1);
	if (c.A && !p.a && free) pickMenu(menuItems[menuSel]);
	if (c.B && !p.b && panelOpen()) showPanel(null);
	sim.menuPrev = { up, down, left, right, a: c.A, b: c.B };
}

// ---- Online (net.js) -----------------------------------------------------------------
const net = new Net({ data: onNet, leave: onLeave });
let sentKey = '', sentAt = 0;
function sendInput(c, now) {   // joiner: controller to the host when it changes (and 4x a second anyway)
	const key = JSON.stringify(c);
	if (key === sentKey && now - sentAt < 250) return;
	sentKey = key; sentAt = now; net.send({ t: 'in', c });
}
const lobbyNames = () => ['Player 1 (host): ' + ROBOTS[robotId].name, ...remotes.map((r) => r.name)];
function renderLobby() {
	if (net.role !== 'host') return;
	$('nStatus').innerHTML = `Code <b class="code">${net.code}</b><br>${lobbyNames().join('<br>')}${remotes.length ? '' : '<br>Waiting for players: give them the code.'}`;
	$('nStart').hidden = !remotes.length;
	net.broadcast({ t: 'lobby', players: lobbyNames() });
}
function dropRobot(rm) { if (!rm.robot) return; world.removeRigidBody(rm.robot.body); scene.remove(rm.robot.mesh); rm.robot = null; }
// Same order as active() in a 2v2: host, then the three slots.
const roster = () => [
	{ key: net.id(), robot: robotId, alliance: robot.alliance, name: 'Player 1: ' + ROBOTS[robotId].name },
	...ais.map((a, i) => (a.taken ? { key: a.taken.id, robot: a.taken.robotId, alliance: a.alliance, name: a.taken.name }
		: { key: 'ai' + i, ai: a.strategy, slot: i, alliance: a.alliance, name: a.label })),
];
function onNet(conn, m) {
	if (net.role === 'host') {
		let rm = remotes.find((r) => r.conn === conn);
		if (m.t === 'hello') {
			if (!rm) {
				if (remotes.length >= 3) { conn.send({ t: 'full' }); return; }
				rm = { id: conn.peer, conn, c: { ly: 0, rx: 0 }, robot: null, slot: -1 };
				remotes.push(rm);
			}
			const id = ROBOTS[m.robot] ? m.robot : DEFAULT_ROBOT;
			if (rm.robotId !== id) dropRobot(rm);
			rm.robotId = id; rm.name = `Player ${remotes.indexOf(rm) + 2}: ${ROBOTS[id].name}`;
			renderLobby();
		} else if (m.t === 'in' && rm) rm.c = m.c;
		return;
	}
	if (m.t === 'lobby') $('nStatus').innerHTML = `Joined <b class="code">${net.code}</b><br>${m.players.join('<br>')}<br>Waiting for the host to start.`;
	else if (m.t === 'full') $('nStatus').textContent = 'That game is full (4 robots).';
	else if (m.t === 'start') startNetGame(m.roster);
	else if (m.t === 's' && sim.game === 'net') applySnapshot(m, field, netRobots, sim);
}
function onLeave(conn) {
	if (net.role === 'host') {
		const rm = remotes.find((r) => r.conn === conn);
		if (!rm) return;
		remotes.splice(remotes.indexOf(rm), 1);
		rm.c = { ly: 0, rx: 0 };   // in a match its robot stops where it is until the next reset
		if (!ais.some((a) => a.taken === rm)) dropRobot(rm);
		toast(`${rm.name} left`);
		renderLobby();
	} else { toast('Lost the host', 'Back to the menu'); setTimeout(() => location.reload(), 1500); }
}
// Joiner: build the host's line-up and draw what it sends.
function startNetGame(list) {
	const me = net.id();
	for (const r of [robot, ...ais]) r.hopper = r.claw = r.clawExtraPiece = r.pincer = r.pincerExtra = null;
	for (const a of ais) a.mesh.visible = false;
	field.clearObjects();
	for (const r of netRobots) if (r !== robot && !ais.includes(r)) { world.removeRigidBody(r.body); scene.remove(r.mesh); }
	netRobots = list.map((e) => {
		let r = robot;   // our own entry: the robot this player picked, already built
		if (e.key !== me && e.ai) { r = ais[e.slot]; r.setStrategy(e.ai); r.mesh.visible = true; }
		else if (e.key !== me) r = new ROBOTS[e.robot].cls(RAPIER, world, scene, field);
		r.alliance = e.alliance; r.netName = e.name; r.netT = null; r.netHad = false;
		return r;
	});
	const mine = list.find((e) => e.key === me);
	$('alliance').value = mine.alliance;
	sim.game = 'net'; sim.menu = false; $('menu').hidden = true; document.body.classList.remove('menu-open');
	toast('ONLINE MATCH', `You are on ${mine.alliance} · Esc leaves the game`);
}
$('nHost').onclick = async () => {
	$('nStatus').textContent = 'Going online...';
	try { await net.host(); renderLobby(); $('nHost').hidden = $('nJoinRow').hidden = true; }
	catch (e) { $('nStatus').textContent = 'Could not go online (' + (e.type || e.message) + '). Needs internet.'; net.close(); }
};
$('nJoin').onclick = async () => {
	const code = $('nCode').value.trim();
	if (code.length !== 4) { $('nStatus').textContent = 'Enter the 4-letter code from the host.'; return; }
	$('nStatus').textContent = 'Connecting...';
	try { await net.join(code); net.send({ t: 'hello', robot: robotId }); $('nHost').hidden = $('nJoinRow').hidden = true; }
	catch (e) { $('nStatus').textContent = e.message || 'Could not connect.'; net.close(); }
};
$('nCode').onkeydown = (e) => { if (e.key === 'Enter') $('nJoin').click(); };
$('nStart').onclick = () => {
	startGame('ai');
	net.broadcast({ t: 'start', roster: roster() });
	net.broadcast(snapshot(field, active(), sim, true));
};

// ---- UI ------------------------------------------------------------------------------
$('btnMatch').onclick = () => { startMatch(); $('btnMatch').blur(); };
$('btnPractice').onclick = () => { if (sim.game !== 'free') { sim.game = 'free'; resetField(); } practice(); $('btnPractice').blur(); };
$('btnReset').onclick = () => { resetField(); $('btnReset').blur(); };
$('btnAuton').onclick = () => { if (sim.mode === 'practice') { stopAuton(); startAuton('practice'); } $('btnAuton').blur(); };
$('btnStop').onclick = () => stopAuton('stopped');
$('btnV5').onclick = () => { $('btnV5').blur(); connectV5(input, toast); };
// Controllers Chrome doesn't pick up by itself (e.g. Switch-Pro-style knockoffs): talk to them directly.
for (const id of ['btnPad', 'mPad']) $(id).onclick = () => { $(id).blur(); connectSwitchPad(input, toast); };
watchPads(input, toast);
if (!hidSupported()) for (const id of ['btnPad', 'mPad']) $(id).hidden = true;
$('layout').onchange = (e) => { input.layout = e.target.value; };
$('alliance').onchange = () => resetField();
$('start').onchange = () => { $('alliance').value = $('start').value.startsWith('red') ? 'red' : 'blue'; resetField(); };
const setSide = (side) => { $('side').value = side; markSide(); toast(`AUTON: ${sel().color.toUpperCase()} ${side.toUpperCase()}`, sideNote()); };
const sideNote = () => (sel().color === 'blue' ? `Blue swaps the path (routine.cpp): runs the ${sel().side === 'right' ? 'LEFT' : 'RIGHT'} path` : `Runs the ${sel().side.toUpperCase()} path`);
const markSide = () => { $('sideNote').textContent = sideNote(); };
$('side').onchange = markSide;
const CAMS = ['driver', 'standing', 'chase', 'orbit', 'top'];
let cam = 'driver';
function setCam(c) {
	cam = c; controls.enabled = cam === 'orbit';
	$('btnCam').textContent = 'View: ' + { driver: 'driver (field photo)', standing: 'driver standing', chase: 'chase', orbit: 'orbit', top: 'top' }[cam];
	camera.fov = cam === "driver" ? 46 : cam === 'standing' ? 50 : 52; camera.updateProjectionMatrix();
	if (cam === 'orbit') { controls.target.set(0, 0, 0); camera.position.copy(W(-120, -40, 90)); }
	resetHead();
}
// Your head in the driver views: turn it to look anywhere (the human player at the Loader, the far
// corner) and walk along the alliance station, like at a real match. Mouse / finger drag looks,
// scroll walks, double-click resets. Keys: J L look left/right, I K up/down, U O walk, H reset.
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const head = { yaw: 0, pitch: 0, walk: 0, tYaw: 0, tPitch: 0, tWalk: 0 };
const HEAD = { holdMs: 2500, yaw: 2.1, up: 0.55, down: 0.6, walk: 48, perPx: 0.0045, keyRate: 1.6, walkRate: 40 };
function resetHead() { head.tYaw = head.tPitch = head.tWalk = 0; head.ay = null; }
const touchHead = () => { head.touched = performance.now(); };
let headDrag = () => false;   // set by the pointer handlers below
const headCam = () => cam === 'driver' || cam === 'standing';
const clampHead = () => {
	head.tYaw = clamp(head.tYaw, -HEAD.yaw, HEAD.yaw);
	head.tPitch = clamp(head.tPitch, -HEAD.down, HEAD.up);
	head.tWalk = clamp(head.tWalk, -HEAD.walk, HEAD.walk);
};
{
	const el = renderer.domElement;
	let drag = null;
	headDrag = () => !!drag;
	el.addEventListener('pointerdown', (e) => { if (!headCam() || sim.menu) return; drag = { x: e.clientX, y: e.clientY, id: e.pointerId }; el.setPointerCapture(e.pointerId); });
	el.addEventListener('pointermove', (e) => {
		if (!drag || e.pointerId !== drag.id) return;
		head.tYaw += (e.clientX - drag.x) * HEAD.perPx; head.tPitch += (e.clientY - drag.y) * HEAD.perPx; touchHead();   // drag the view like grabbing it
		drag.x = e.clientX; drag.y = e.clientY; clampHead();
	});
	const end = () => { drag = null; };
	el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end);
	el.addEventListener('dblclick', () => { if (headCam()) resetHead(); });
	el.addEventListener('wheel', (e) => {
		if (!headCam() || sim.menu) return;
		e.preventDefault();
		head.tWalk += (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * 0.06; clampHead();
	}, { passive: false });
	el.style.touchAction = 'none';
}
function stepHead(dt) {
	if (headCam() && !sim.menu) {
		const has = (c) => input.keys.has(c);
		const ky = (has('KeyJ') ? 1 : 0) - (has('KeyL') ? 1 : 0), kp = (has('KeyI') ? 1 : 0) - (has('KeyK') ? 1 : 0);
		if (ky || kp || headDrag()) touchHead();
		head.tYaw += ky * HEAD.keyRate * dt;
		head.tPitch += kp * HEAD.keyRate * 0.6 * dt;
		// Let go for a couple of seconds and your eyes go back to following the robot.
		if (performance.now() - (head.touched || 0) > HEAD.holdMs) { const d = Math.exp(-dt * 2.5); head.tYaw *= d; head.tPitch *= d; }
		head.tWalk += ((has('KeyO') ? 1 : 0) - (has('KeyU') ? 1 : 0)) * HEAD.walkRate * dt;
		if (has('KeyH')) resetHead();
		clampHead();
	}
	const a = 1 - Math.exp(-dt * 14);   // a head turns fast but not instantly
	head.yaw += (head.tYaw - head.yaw) * a; head.pitch += (head.tPitch - head.pitch) * a; head.walk += (head.tWalk - head.walk) * (1 - Math.exp(-dt * 5));
}
// ---- Controls page -------------------------------------------------------------------
const XBOX = { position: { A: 'B', B: 'A', X: 'Y', Y: 'X' }, letter: { A: 'A', B: 'B', X: 'X', Y: 'Y' } };
function renderControls() {
	const x = XBOX[input.layout], k = (...a) => a.map((c) => `<kbd>${c}</kbd>`).join(' ');
	const rows = [
		['Drive forward / back', 'Left stick ↕', 'Left stick ↕', k('W', 'S'), 'The drive is the real thing: V5 motors, gear slop, omni wheels that slide sideways, coast after you let go. Feather the sticks. With the cascade up it rocks and can tip if you stop hard. Keys ramp: tap = slow, hold = full, Shift = half'],
		['Turn', 'Right stick ↔', 'Right stick ↔', k('A', 'D')],
		['Lift up (cascade)', k('L1'), k('LB'), k('R')],
		['Lift down', k('L2'), k('LT'), k('G')],
		...robot.constructor.controlRows(k, x),
		['Auton side', k('←') + ' ' + k('→'), 'D-pad ← →', k('←') + ' ' + k('→'), 'Like the Brain\'s RED L / RED R / BLUE L / BLUE R buttons. Blue swaps the path in routine.cpp'],
		['Practice auton (15 s cutoff)', k('↓'), 'D-pad ↓', k('↓'), 'Free drive only, like autonomous_match_sim()'],
		...(robot.constructor.hasMacro === false ? [] : [['Run the routine as a macro', 'Hold ' + k('B') + ', press ' + k('Y'), 'Hold ' + k(x.B) + ', press ' + k(x.Y), 'Hold ' + k('B') + ', press ' + k('Y')]]),
		['E-stop a practice run / macro', k('L1') + '+' + k('R1'), k('LB') + '+' + k('RB'), k('R') + '+' + k('E'), k('X') + '+' + k('A') + ' blocks the lift and claw buttons while held'],
	];
	$('ctrlRows').innerHTML = rows.map(([a, v, xb, kb, note]) => `<tr><td>${a}${note ? `<small>${note}</small>` : ''}</td><td>${v}</td><td>${xb}</td><td>${kb}</td></tr>`).join('');
}
function showControls(on) { renderControls(); $('controls').hidden = !on; }
$('btnHelp').onclick = () => { $('btnHelp').blur(); showControls(true); };
$('btnHelpClose').onclick = () => { input.cancelSetup(); showControls(false); };
$('btnPadSetup').onclick = () => { $('btnPadSetup').blur(); input.startSetup((m) => { $('padSetupMsg').textContent = m; }, () => toast('CONTROLLER SET')); };
$('btnPadReset').onclick = () => { $('btnPadReset').blur(); input.clearMap(); $('padSetupMsg').textContent = 'Back to the default layout.'; };
$('controls').onclick = (e) => { if (e.target.id === 'controls') showControls(false); };
addEventListener('keydown', (e) => {
	if (e.target.closest?.('textarea, input, select')) return;
	if (e.key === '?' || e.code === 'F1') { e.preventDefault(); showControls($('controls').hidden); }
	if (e.code === 'Escape' && input.setup) { input.cancelSetup(); return; }
	if (e.code === 'Escape' && sim.game === 'net') { location.reload(); return; }   // shortcut: leaving reloads to a clean offline sim
	if (e.code === 'Escape') { if (!$('controls').hidden) showControls(false); else if (sim.menu && sim.game) { sim.menu = false; $('menu').hidden = true; document.body.classList.remove('menu-open'); } else showMenu(); }
});
setCam('driver');
$('btnCam').onclick = () => { setCam(CAMS[(CAMS.indexOf(cam) + 1) % CAMS.length]); $('btnCam').blur(); };
addEventListener('keydown', (e) => {
	if (e.target.closest?.('textarea, input, select')) return;
	if (sim.menu) return;
	if (e.code === 'KeyV') setCam(CAMS[(CAMS.indexOf(cam) + 1) % CAMS.length]);
	if (e.code === 'KeyT') resetField();
	if (e.code === 'KeyP') $('btnPractice').onclick();
	if (e.code === 'KeyM') startMatch();
});

// Driver views. 'driver' matches the team's photo from behind the alliance-station wall (camera
// fitted to it: 26" back from the wall, eyes 44" up, looking 32 degrees down, ~44 degree vertical
// field of view); the head turns a little toward the robot. 'standing' = eyes at 64".
const EYE = { back: 26, h: 44, pitch: 30 };
const UP = new THREE.Vector3(0, 1, 0);
const wrapA = (a) => Math.atan2(Math.sin(a), Math.cos(a));
const beyond = (e, zone) => Math.sign(e) * Math.max(0, Math.abs(e) - zone);
// Eyes follow the robot on their own: the view rests on the field (the photo's angle) and only turns
// once the robot drifts off-centre (15 degrees sideways, 8 up/down), so it stays in view wherever you drive.
// Manual look adds on top. Looking off to the side you hold your head level instead of 30 degrees down.
function aimHead(base, robotPos, dt) {
	const pos = camera.position;
	const ang = (v) => { const d = v.clone().sub(pos); return [Math.atan2(d.x, d.z), Math.atan2(d.y, Math.hypot(d.x, d.z))]; };
	const [by, bp] = ang(base), [ry, rp] = ang(robotPos.clone().add(UP.clone().multiplyScalar(6 * IN)));
	const wy = by + beyond(wrapA(ry - by), 0.26), wp = bp + beyond(rp - bp, 0.14);
	if (head.ay == null) { head.ay = wy; head.ap = wp; }
	const k = 1 - Math.exp(-dt * 4);
	head.ay += wrapA(wy - head.ay) * k; head.ap += (wp - head.ap) * k;
	const yaw = head.ay + head.yaw, pitch = head.ap + head.pitch + 0.4 * Math.sin(Math.min(Math.abs(head.yaw), Math.PI / 2));
	camera.lookAt(pos.clone().add(new THREE.Vector3(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch))));
}
function updateCamera(dt) {
	stepHead(dt);
	const p = robot.pos();
	if (sim.menu) {   // the robot you drive turns slowly on the right of the title menu
		const a = performance.now() / 7000, d = new THREE.Vector3(-Math.cos(a), 0, -Math.sin(a));
		camera.position.set(p.x - d.x * 1.6, 0.9, p.z - d.z * 1.6);   // high enough to see over the wall rail
		const side = innerWidth > 760 ? 0.42 : 0;   // aim left of the robot so it sits right of the menu
		camera.lookAt(p.x + d.z * side, 0.1, p.z - d.x * side);
		return;
	}
	const red = $('alliance').value === 'red', s = red ? 1 : -1;
	const spot = ({ left: 20, centre: 0, right: -20 }[$('spot').value] - head.walk) * s;
	if (cam === 'chase') {
		const back = new THREE.Vector3(-1, 0, 0).applyQuaternion(robot.quat());
		const want = p.clone().addScaledVector(back, 0.9).add(new THREE.Vector3(0, 0.6, 0));
		camera.position.lerp(want, 0.12);
		camera.lookAt(p.x, p.y + 0.2, p.z);
	} else if (cam === 'driver') {
		const back = WALL + 2 + EYE.back;
		camera.position.copy(W(-s * back, spot, EYE.h));
		aimHead(W(-s * (back - EYE.h / Math.tan((EYE.pitch * Math.PI) / 180)), spot * 0.7, 0), p, dt);
	} else if (cam === 'standing') {
		camera.position.copy(W(-s * (WALL + 2 + 28), spot, 64));
		aimHead(W(-s * 20, spot * 0.5, 0), p, dt);
	} else if (cam === 'top') {
		camera.position.set(0, 4.6, 0.001);
		camera.lookAt(0, 0, 0);
	} else controls.update();
}

const fmtClock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
// The scoreboard only changes once a new score has held for half a second, so a pin wobbling on
// the edge of a goal (or a piece mid-bounce) doesn't make the numbers flicker.
let shown = null, pending = null, pendingAt = 0;
function steadyScore(sc) {
	const now = performance.now(), same = (a, b) => a && a.red === b.red && a.blue === b.blue;
	if (!shown || sim.menu) { shown = sc; return sc; }
	if (same(shown, sc)) { pending = null; shown = sc; return sc; }
	if (!same(pending, sc)) { pending = sc; pendingAt = now; }
	if (now - pendingAt > 500) { shown = sc; pending = null; }
	return { ...sc, red: shown.red, blue: shown.blue };
}
function updateHud(score) {
	const skills = sim.game === 'skills', label = { practice: 'PRACTICE', auton: 'AUTONOMOUS', driver: skills ? 'DRIVE SKILLS' : 'DRIVER', ended: skills ? 'SKILLS OVER' : 'MATCH OVER' }[sim.mode];
	const run = sim.auton && sim.autonKind !== 'match' ? (sim.autonKind === 'macro' ? ' · MACRO' : ' · AUTON TEST') : '';
	$('mode').textContent = label + run + robot.dirTag();
	const pc = sim.autonKind === 'practice' ? AUTON_S - sim.autonT : null;
	$('clock').textContent = pc != null ? fmtClock(Math.max(0, pc)) : sim.mode === 'practice' ? '--:--' : fmtClock(Math.max(0, sim.clock));
	const s = sim.final || steadyScore(score);
	$('red').textContent = s.red; $('blue').textContent = s.blue;
	for (const a of ['red', 'blue']) {
		const L = field.loads[a];
		$(a + 'Loads').textContent = humans.unlimited ? 'LOADS ∞' : `${L.cups} CUPS · ${L.pins} PINS${L.yellow ? ' +Y' : ''}`;
		$(a + 'Loads').title = 'Match loads left for this alliance (10 Cups, 10 alliance/yellow Pins, 1 yellow/yellow)';
	}
	// Who owns each quarter's yellow pins (same colours as the light bars on the wall and the goal rings).
	$('toggles').innerHTML = ['red1', 'red2', 'blue1', 'blue2'].map((q) => {
		const own = s.toggles[q], name = q.replace(/(\d)/, ' $1').toUpperCase();
		return `<span class="tg own-${own}" title="${name} Toggle: yellow pins in this quarter score for ${own === 'yellow' ? 'nobody' : own}">${name}<b>${own === 'yellow' ? '—' : own.toUpperCase()}</b></span>`;
	}).join('');
	$('detail').textContent = `Pins placed ${s.placedPins} · halves R${s.halves.red} B${s.halves.blue} Y→R${s.halves.yellowRed} Y→B${s.halves.yellowBlue} `;
	const cs = robot.clawHud();
	if ($('clawState').dataset.mode !== cs[0] || $('clawState').textContent !== cs[1]) { $('clawState').dataset.mode = cs[0]; $('clawState').textContent = cs[1]; }
	const held = robot.heldText((o) => (o.kind === 'cup' ? 'cup' : o.top + '/' + o.bottom + ' pin'));
	const temp = robot.drive.maxTemp(), hot = temp >= 55 ? ` (HOT: ${temp >= 60 ? 'quarter' : 'half'} power)` : '';
	const tip = robot.tipped() ? 'TIPPED · ' : Math.abs(robot.drive.pitch.th) > 0.03 ? 'WHEELIE · ' : '';
	$('robot').textContent = `${tip}Lift ${robot.liftIn().toFixed(1)}" (${robot.liftPos().toFixed(0)}) · Holding ${held} · ` +
		`${humans.status(robot) ? humans.status(robot) + ' · ' : ''}Drive ${robot.driveName()} ${robot.brake} · motors ${temp.toFixed(0)}°C${hot} · Midfield ${robot.inMidfield() ? 'YES' : 'no'}`;
	$('source').textContent = input.source;
}

// ---- Loop ----------------------------------------------------------------------------
resetField();
let last = performance.now(), acc = 0, frame = 0, score = field.score({ red: 0, blue: 0 });
let latest = { ly: 0, rx: 0 };
// Controller states as the Brain sees them: LATENCY_S late, read once per 20 ms loop.
function delayedInput() {
	const h = sim.hist, want = robot.t - LATENCY_S;
	while (h.length > 2 && h[1].t <= want) h.shift();
	return h.length ? h[0].c : latest;
}
const isPractice = () => sim.mode === 'practice';
function control(c) {
	const ctrl = { ...c };   // don't flip the caller's copy
	if ($('invY').checked) ctrl.ly = -ctrl.ly;
	if ($('invX').checked) ctrl.rx = -ctrl.rx;
	const driverMode = sim.mode === 'practice' || sim.mode === 'driver';
	if (sim.auton && sim.autonKind !== 'match' && ctrl.L1 && ctrl.R1) { log('E-STOP (L1+R1)'); sim.auton.estop(); stopAuton('E-STOPPED'); robot.op.prev = { ...ctrl }; return; }
	if (driverMode && !sim.auton) robot.opcontrol(ctrl, {
		practiceAuton: isPractice() ? () => startAuton('practice') : null,
		macro: () => startAuton('macro'),
		side: (sd) => { if (!sim.auton) setSide(sd); },
	});
	else robot.op.prev = { ...ctrl };
	if (sim.game === 'ai') for (const a of ais) if (a.taken) {   // online players: their controller, driver period only
		const r = a.taken.robot, c2 = a.taken.c;
		if (driverMode) r.opcontrol(c2, {}); else r.op.prev = { ...c2 };
	}
}
function physicsStep() {
	sim.hist.push({ t: robot.t, c: latest });
	if ((sim.loopAcc += DT) >= LOOP_S - 1e-9) { sim.loopAcc -= LOOP_S; control(delayedInput()); }
	if (sim.auton) {
		sim.autonT += DT;
		const done = sim.auton.tick();
		if (done) stopAuton();
		else if (sim.autonKind === 'practice' && sim.autonT >= AUTON_S) { log('CUT OFF at 15s'); stopAuton('CUT OFF at 15s'); input.rumble(400); }
	}
	if (sim.mode === 'auton' || sim.mode === 'driver') {
		sim.clock -= DT;
		if (sim.clock <= 0 && sim.mode === 'auton') {
			stopAuton('time');
			score = field.score(mid(), true);
			log(`Auton score: red ${score.red} / blue ${score.blue}`);
			sim.mode = 'driver'; sim.clock = DRIVER_S;
			input.rumble(250);
		} else if (sim.clock <= 0 && sim.mode === 'driver') {
			sim.mode = 'ended'; sim.endT = robot.t;
			robot.leftCmd = robot.rightCmd = 0; robot.mechStopAll();
			for (const a of ais) { a.stop(); if (a.taken) { a.taken.robot.leftCmd = a.taken.robot.rightCmd = 0; a.taken.robot.mechStopAll(); } }
		}
	}
	// <SC1>: scored once things settle, here 3 s after the buzzer.
	if (sim.mode === 'ended' && !sim.final && robot.t - sim.endT > 3) { sim.final = field.score(mid()); log(`FINAL red ${sim.final.red} / blue ${sim.final.blue}`); }
	const live = sim.mode === 'auton' || sim.mode === 'driver';
	for (const a of ais) if (sim.game === 'ai' && !a.taken) { a.clockLeft = sim.mode === 'driver' ? sim.clock : null; a.period = sim.mode; if (live) a.think(DT, active()); else a.stop(); }
	for (const r of active()) r.step(DT);
	humans.step(DT, robot.alliance, sim.mode === 'practice' || sim.mode === 'driver');
	field.stepLoaders(DT);
	field.stepToggles(DT, active());
	field.stepNests(DT, active());
	world.step();
	clampVelocities(field.pins); clampVelocities(field.cups);
	for (const r of active()) { r.clampVel(); r.holdAtToggle(); }
	// Online host: ~30 updates a second to the joiners, everything every 4 s.
	if (net.role === 'host' && sim.game === 'ai' && net.conns.length && ++sim.netTick % 4 === 0) net.broadcast(snapshot(field, active(), sim, sim.netTick % 480 === 0));
}
function tick(now) {
	const frameDt = Math.min(0.1, (now - last) / 1000);
	last = now; acc += frameDt;
	const c = input.poll();
	if (sim.menu) { menuPad(c); acc = 0; }
	else if (sim.game === 'net') { sendInput(c, now); smooth([...field.pins, ...field.cups, ...netRobots], frameDt); acc = 0; }
	else { latest = c; while (acc >= DT) { acc -= DT; physicsStep(); } }
	field.syncMeshes();
	for (const r of active()) r.syncMesh(frameDt);
	updateTags();
	updateCamera(frameDt);
	// A bug in the scoreboard must never stop the field from being drawn.
	if (frame++ % 6 === 0) { try { score = field.score(mid()); updateHud(score); } catch (e) { if (!tick.warned) { console.error(e); tick.warned = true; } } }
	renderer.render(scene, camera);
	requestAnimationFrame(tick);
}
// Headless testing: run `seconds` of sim time right now with a fixed controller state.
function advance(seconds, ctrl = {}) {
	latest = { ly: 0, rx: 0, ...ctrl };
	for (let i = 0; i < Math.round(seconds / DT); i++) physicsStep();
	field.syncMeshes(); for (const r of active()) r.syncMesh(0);
	return field.score(mid());
}
function mid() { const m = { red: 0, blue: 0 }; for (const r of active()) if (r.inMidfield()) m[r.alliance]++; return m; }
// Name tags over the AI robots.
const tagEls = ais.map(() => { const d = document.createElement('div'); d.className = 'tag'; $('tags').appendChild(d); return d; });
function updateTags() {
	const tagged = sim.game === 'net' ? netRobots.filter((r) => r !== robot) : ais.map((a) => (a.taken ? a.taken.robot : a));
	tagEls.forEach((el, i) => {
		const a = tagged[i];
		const v = a && a.pos().add(new THREE.Vector3(0, 24 * IN, 0)).project(camera);
		const show = a && (sim.game === 'ai' || sim.game === 'net') && !sim.menu && v.z < 1;
		el.style.display = show ? 'block' : 'none';
		if (!show) return;
		const r = $('view').getBoundingClientRect();
		el.className = 'tag ' + a.alliance; el.textContent = a.netName || ais.find((x) => x.taken?.robot === a)?.taken.name || a.label;
		el.style.left = ((v.x + 1) / 2) * r.width + 'px'; el.style.top = ((1 - v.y) / 2) * r.height + 'px';
	});
}
markSide();
renderRobotPick();
requestAnimationFrame(tick);
$('loading').remove();
// Auton routine: routine.cpp is copied from the robot code (tools/sync-robot-code.sh). Load the whole
// file (constants, helpers and run_routine()) into the editor unless it's already been edited here.
const routineDefault = $('routine').value;
// The single-file build (TitaniumSim.html) carries routine.cpp inside it, since file:// can't fetch.
const routineSrc = window.ROUTINE_CPP != null ? Promise.resolve(window.ROUTINE_CPP)
	: fetch('routine.cpp', { cache: 'no-cache' }).then((r) => (r.ok ? r.text() : null));
routineSrc.then((src) => {
	if (!src || !/run_routine\s*\(\s*\)/.test(src) || $('routine').value !== routineDefault) return;
	$('routine').value = src.replace(/^\s*#include.*\n/gm, '').replace(/^\n+/, '');
}).catch(() => {});
// Offline app: cache every file so the site opens with no internet once it's been visited / installed.
if ('serviceWorker' in navigator && location.protocol.startsWith('http') && !window.ROUTINE_CPP) navigator.serviceWorker.register('sw.js').catch(() => {});
window.sim = { robot, ais, startGame, showMenu, input, field, world, sim, toField, IN, W, WALL, advance, resetField, startAuton, stopAuton, $, camera, controls, setCam, humans, setSide };   // for debugging in the console
