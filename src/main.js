// main.js — entry point: UI, preview 3D y orquestación del corte.

import * as THREE from 'three';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';

import { planGrid, cutModel } from './cutter.js';
import { packPieces } from './layout.js';
import { MAX_PLANE_SHIFT } from './geometryMath.js';
import { build3MF, downloadBlob, exportGeometryOf } from './threemf.js';

// ---------- referencias UI ----------
const fileInput = document.getElementById('fileInput');
const modelInfo = document.getElementById('modelInfo');
const preset = document.getElementById('preset');
const bedXEl = document.getElementById('bedX');
const bedYEl = document.getElementById('bedY');
const bedZEl = document.getElementById('bedZ');
const marginEl = document.getElementById('margin');
const gridPreview = document.getElementById('gridPreview');
const cutButton = document.getElementById('cutButton');
const statusEl = document.getElementById('status');
const resultsEl = document.getElementById('results');
const viewToggle = document.getElementById('viewToggle');
const btnAssembled = document.getElementById('viewAssembled');
const btnPlates = document.getElementById('viewPlates');
const plateInfo = document.getElementById('plateInfo');

const planesPanel = document.getElementById('planesPanel');
const planesList = document.getElementById('planesList');
const resetPlanesBtn = document.getElementById('resetPlanes');
const resetRotBtn = document.getElementById('resetRot');
const rotList = document.getElementById('rotList');

const addPegsEl = document.getElementById('addPegs');
const pegDiameterEl = document.getElementById('pegDiameter');
const pegLengthEl = document.getElementById('pegLength');
const pegMaxPerFaceEl = document.getElementById('pegMaxPerFace');
const pegClearanceEl = document.getElementById('pegClearance');

// ---------- estado ----------
let currentGeometry = null;
let currentFileName = 'modelo';
let lastPieces = [];
let pieceColors = [];
let currentView = 'assembled';

// Desplazamiento de cada plano de corte interior, en [-1, 1] (0 = equidistante).
let planeOffsets = { x: [], y: [], z: [] };
// Inclinación de la grilla de corte, en grados sobre cada eje.
let gridRotation = { x: 0, y: 0, z: 0 };

// Estado del preview de planos y de su arrastre con el mouse.
let planeMeshes = [];
let planeGroupQuat = new THREE.Quaternion();
let currentPlan = null;
let dragState = null;
let planeControls = { x: [], y: [], z: [] };

/**
 * La rotación de la grilla se implementa rotando el MODELO y cortando alineado a
 * los ejes, que es geométricamente lo mismo y no toca el motor de corte. Después
 * las piezas se rotan de vuelta con la inversa, así todo queda en el sistema de
 * coordenadas original del STL.
 */
function gridQuaternion() {
	const rad = Math.PI / 180;
	const e = new THREE.Euler(
		gridRotation.x * rad,
		gridRotation.y * rad,
		gridRotation.z * rad,
		'XYZ'
	);
	return new THREE.Quaternion().setFromEuler(e);
}

function hasRotation() {
	return gridRotation.x !== 0 || gridRotation.y !== 0 || gridRotation.z !== 0;
}

/** El modelo en el sistema en el que se corta (rotado si el usuario giró la grilla). */
function workingGeometry() {
	const g = currentGeometry.clone();
	if (hasRotation()) g.applyQuaternion(gridQuaternion());
	return g;
}

// ---------- three.js viewer ----------
const container = document.getElementById('viewerContainer');
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x14161a);

// Convención de impresión 3D: Z es la vertical.
const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 10000);
camera.up.set(0, 0, 1);
camera.position.set(200, -250, 180);

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(window.devicePixelRatio);
container.appendChild(renderer.domElement);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;

scene.add(new THREE.AmbientLight(0xffffff, 0.6));
const dirLight = new THREE.DirectionalLight(0xffffff, 1.1);
dirLight.position.set(1, -2, 3);
scene.add(dirLight);
const dirLight2 = new THREE.DirectionalLight(0xffffff, 0.4);
dirLight2.position.set(-2, 1, -1);
scene.add(dirLight2);

const modelGroup = new THREE.Group();
scene.add(modelGroup);

const helperGroup = new THREE.Group();
scene.add(helperGroup);

function resizeRenderer() {
	const w = container.clientWidth;
	const h = container.clientHeight;
	renderer.setSize(w, h);
	camera.aspect = w / h;
	camera.updateProjectionMatrix();
}
window.addEventListener('resize', resizeRenderer);
resizeRenderer();

(function animate() {
	requestAnimationFrame(animate);
	controls.update();
	renderer.render(scene, camera);
})();

function frameCameraToObject(object3d) {
	const box = new THREE.Box3().setFromObject(object3d);
	if (box.isEmpty()) return;
	const size = new THREE.Vector3();
	const center = new THREE.Vector3();
	box.getSize(size);
	box.getCenter(center);
	const maxDim = Math.max(size.x, size.y, size.z, 1);
	const dist = maxDim * 1.4;
	camera.position.copy(center).add(new THREE.Vector3(dist, -dist, dist * 0.8));
	controls.target.copy(center);
	camera.near = maxDim / 100;
	camera.far = maxDim * 50;
	camera.updateProjectionMatrix();
}

function clearGroup(group) {
	while (group.children.length) {
		const child = group.children.pop();
		child.geometry?.dispose?.();
		if (Array.isArray(child.material)) child.material.forEach((m) => m.dispose());
		else child.material?.dispose?.();
	}
}

function pieceColor(index, total) {
	const hue = (index / Math.max(1, total)) * 300;
	return new THREE.Color(`hsl(${hue}, 65%, 55%)`);
}

/** Dibuja el contorno de una cama de impresión en el plano XY, con su grilla. */
function addBedHelper(originX, originY, bed, label) {
	const outline = new THREE.LineLoop(
		new THREE.BufferGeometry().setFromPoints([
			new THREE.Vector3(originX, originY, 0),
			new THREE.Vector3(originX + bed.x, originY, 0),
			new THREE.Vector3(originX + bed.x, originY + bed.y, 0),
			new THREE.Vector3(originX, originY + bed.y, 0),
		]),
		new THREE.LineBasicMaterial({ color: 0x5b6473 })
	);
	helperGroup.add(outline);

	const step = 25;
	const pts = [];
	for (let gx = step; gx < bed.x; gx += step) {
		pts.push(new THREE.Vector3(originX + gx, originY, 0), new THREE.Vector3(originX + gx, originY + bed.y, 0));
	}
	for (let gy = step; gy < bed.y; gy += step) {
		pts.push(new THREE.Vector3(originX, originY + gy, 0), new THREE.Vector3(originX + bed.x, originY + gy, 0));
	}
	helperGroup.add(new THREE.LineSegments(
		new THREE.BufferGeometry().setFromPoints(pts),
		new THREE.LineBasicMaterial({ color: 0x2b3039 })
	));
}

function showOriginalModel(geometry) {
	clearGroup(modelGroup);
	clearGroup(helperGroup);
	const mat = new THREE.MeshStandardMaterial({ color: 0x4f8cff, metalness: 0.1, roughness: 0.6 });
	modelGroup.add(new THREE.Mesh(geometry, mat));
	frameCameraToObject(modelGroup);
}

/**
 * Dibuja los planos de corte como rectángulos translúcidos sobre el modelo.
 * Es un preview barato: no ejecuta CSG, solo muestra dónde va a cortar, así se
 * puede mover un plano y ver el efecto al instante.
 */
function drawCutPlanes(plan) {
	clearGroup(helperGroup);
	if (!plan) return;

	const { n, boundaries, minP, maxP } = plan;
	// Los planos se calculan en el sistema rotado; para superponerlos sobre el
	// modelo (que se muestra sin rotar) hay que aplicarles la rotación inversa.
	const group = new THREE.Group();
	if (hasRotation()) group.quaternion.copy(gridQuaternion().clone().invert());

	const faceMat = new THREE.MeshBasicMaterial({
		color: 0xff9d4f, transparent: true, opacity: 0.18,
		side: THREE.DoubleSide, depthWrite: false,
	});
	const edgeMat = new THREE.LineBasicMaterial({ color: 0xff9d4f, transparent: true, opacity: 0.7 });

	planeMeshes = [];

	const addPlane = (axis, pos, idx) => {
		const w = maxP.x - minP.x, d = maxP.y - minP.y, h = maxP.z - minP.z;
		let geo, corners;
		if (axis === 'x') {
			// OJO con el orden: rotateY(90°) manda el ANCHO del PlaneGeometry al eje Z
			// y el ALTO al eje Y. Por eso va (h, d) y no (d, h); al revés el rectángulo
			// sale con las proporciones cambiadas y el plano parece estar torcido.
			geo = new THREE.PlaneGeometry(h, d);
			geo.rotateY(Math.PI / 2);
			geo.translate(pos, (minP.y + maxP.y) / 2, (minP.z + maxP.z) / 2);
			corners = [
				[pos, minP.y, minP.z], [pos, maxP.y, minP.z],
				[pos, maxP.y, maxP.z], [pos, minP.y, maxP.z],
			];
		} else if (axis === 'y') {
			geo = new THREE.PlaneGeometry(w, h);
			geo.rotateX(Math.PI / 2);
			geo.translate((minP.x + maxP.x) / 2, pos, (minP.z + maxP.z) / 2);
			corners = [
				[minP.x, pos, minP.z], [maxP.x, pos, minP.z],
				[maxP.x, pos, maxP.z], [minP.x, pos, maxP.z],
			];
		} else {
			geo = new THREE.PlaneGeometry(w, d);
			geo.translate((minP.x + maxP.x) / 2, (minP.y + maxP.y) / 2, pos);
			corners = [
				[minP.x, minP.y, pos], [maxP.x, minP.y, pos],
				[maxP.x, maxP.y, pos], [minP.x, maxP.y, pos],
			];
		}
		const mesh = new THREE.Mesh(geo, faceMat);
		mesh.userData.plane = { axis, idx };
		group.add(mesh);
		planeMeshes.push(mesh);

		group.add(new THREE.LineLoop(
			new THREE.BufferGeometry().setFromPoints(corners.map((c) => new THREE.Vector3(...c))),
			edgeMat
		));
	};

	for (let i = 1; i < n.x; i++) addPlane('x', boundaries.x[i], i - 1);
	for (let j = 1; j < n.y; j++) addPlane('y', boundaries.y[j], j - 1);
	for (let k = 1; k < n.z; k++) addPlane('z', boundaries.z[k], k - 1);

	helperGroup.add(group);

	// Datos que necesita el arrastre con el mouse.
	planeGroupQuat = group.quaternion.clone();
	currentPlan = plan;
	scene.updateMatrixWorld(true);
}

// ---------- arrastrar los planos con el mouse ----------

/**
 * Parámetro t del punto de la recta `A + t·u` más cercano a la semirrecta `B + s·v`.
 * Se usa para traducir el movimiento del mouse en un desplazamiento del plano a lo
 * largo de su normal: la recta es el eje de corte y la semirrecta, el rayo de la cámara.
 * Devuelve null si son casi paralelos (ahí el gesto es ambiguo y conviene ignorarlo).
 */
function closestTOnLineToRay(A, u, B, v) {
	const w0 = new THREE.Vector3().subVectors(A, B);
	const a = u.dot(u);
	const b = u.dot(v);
	const c = v.dot(v);
	const d = u.dot(w0);
	const e = v.dot(w0);
	const denom = a * c - b * b;
	if (Math.abs(denom) < 1e-9) return null;
	return (b * e - c * d) / denom;
}

const dragRaycaster = new THREE.Raycaster();
const pointerNDC = new THREE.Vector2();

function pointerToNDC(event) {
	const rect = renderer.domElement.getBoundingClientRect();
	pointerNDC.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
	pointerNDC.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
	return pointerNDC;
}

function planeUnderPointer(event) {
	if (!planeMeshes.length) return null;
	dragRaycaster.setFromCamera(pointerToNDC(event), camera);
	const hits = dragRaycaster.intersectObjects(planeMeshes, false);
	return hits.length ? hits[0] : null;
}

/** Normal del plano en coordenadas del mundo (la grilla puede estar inclinada). */
function planeNormalWorld(axis) {
	const base = axis === 'x' ? new THREE.Vector3(1, 0, 0)
		: axis === 'y' ? new THREE.Vector3(0, 1, 0)
			: new THREE.Vector3(0, 0, 1);
	return base.applyQuaternion(planeGroupQuat).normalize();
}

// El listener va en el CONTENEDOR y en fase de captura, no en el canvas: así corre
// antes que el de OrbitControls y puedo cortarle el evento con stopPropagation.
// Si lo pusiera en el canvas, OrbitControls ya habría arrancado su rotación y
// quedaría a medio camino al deshabilitarlo.
container.addEventListener('pointerdown', (event) => {
	const hit = planeUnderPointer(event);
	if (!hit) return;

	event.stopPropagation();

	const { axis, idx } = hit.object.userData.plane;
	const n = currentPlan.n[axis];
	const slice = (currentPlan.maxP[axis] - currentPlan.minP[axis]) / n;
	const normal = planeNormalWorld(axis);

	const t0 = closestTOnLineToRay(hit.point, normal, dragRaycaster.ray.origin, dragRaycaster.ray.direction);
	if (t0 === null) return;

	dragState = {
		axis, idx, slice, normal,
		anchor: hit.point.clone(),
		t0,
		startOffset: planeOffsets[axis][idx] || 0,
	};

	controls.enabled = false; // que no rote la cámara mientras arrastro
	try { renderer.domElement.setPointerCapture(event.pointerId); } catch (e) { /* sin captura, igual funciona */ }
	renderer.domElement.style.cursor = 'grabbing';
	event.preventDefault();
}, true);

renderer.domElement.addEventListener('pointermove', (event) => {
	if (!dragState) {
		// Solo feedback de cursor cuando el mouse pasa por encima de un plano.
		renderer.domElement.style.cursor = planeUnderPointer(event) ? 'grab' : '';
		return;
	}

	dragRaycaster.setFromCamera(pointerToNDC(event), camera);
	const t = closestTOnLineToRay(
		dragState.anchor, dragState.normal,
		dragRaycaster.ray.origin, dragRaycaster.ray.direction
	);
	if (t === null) return;

	const deltaMm = t - dragState.t0;
	const offset = dragState.startOffset + deltaMm / (MAX_PLANE_SHIFT * dragState.slice);
	const clamped = Math.max(-1, Math.min(1, offset));

	planeOffsets[dragState.axis][dragState.idx] = clamped;
	syncPlaneSlider(dragState.axis, dragState.idx, clamped);
	updateGridPreview();
});

function endDrag(event) {
	if (!dragState) return;
	dragState = null;
	controls.enabled = true;
	renderer.domElement.style.cursor = '';
	if (event && event.pointerId !== undefined) {
		try { renderer.domElement.releasePointerCapture(event.pointerId); } catch (e) { /* ya liberado */ }
	}
}

renderer.domElement.addEventListener('pointerup', endDrag);
renderer.domElement.addEventListener('pointercancel', endDrag);

/** Mantiene el slider en sintonía cuando el plano se movió arrastrando. */
function syncPlaneSlider(axis, idx, offset) {
	const ctrl = planeControls[axis] && planeControls[axis][idx];
	if (!ctrl) return;
	const pct = Math.round(offset * 100);
	ctrl.slider.value = String(pct);
	ctrl.value.textContent = `${pct}%`;
}

/** (Re)construye los sliders, uno por plano interior. */
function buildPlaneSliders(n) {
	const signature = `${n.x},${n.y},${n.z}`;
	if (planesList.dataset.signature === signature) return; // misma grilla, no hace falta
	planesList.dataset.signature = signature;
	planesList.innerHTML = '';

	planeOffsets = { x: [], y: [], z: [] };
	planeControls = { x: [], y: [], z: [] };
	const total = (n.x - 1) + (n.y - 1) + (n.z - 1);
	planesPanel.style.display = total > 0 ? '' : 'none';
	if (total === 0) return;

	for (const axis of ['x', 'y', 'z']) {
		const count = n[axis];
		for (let idx = 0; idx < count - 1; idx++) {
			planeOffsets[axis].push(0);

			const row = document.createElement('div');
			row.className = 'plane-row';

			const label = document.createElement('span');
			label.textContent = count > 2 ? `${axis.toUpperCase()} · ${idx + 1}` : axis.toUpperCase();
			row.appendChild(label);

			const slider = document.createElement('input');
			slider.type = 'range';
			slider.min = '-100';
			slider.max = '100';
			slider.value = '0';
			row.appendChild(slider);

			const value = document.createElement('span');
			value.className = 'plane-value';
			value.textContent = '0%';
			row.appendChild(value);

			slider.addEventListener('input', () => {
				planeOffsets[axis][idx] = Number(slider.value) / 100;
				value.textContent = `${slider.value}%`;
				onSettingChanged();
			});

			planeControls[axis].push({ slider, value });
			planesList.appendChild(row);
		}
	}
}

/** Vista 1: piezas en su posición original, ensambladas. */
function showAssembled() {
	clearGroup(modelGroup);
	clearGroup(helperGroup);
	lastPieces.forEach((piece, idx) => {
		const mat = new THREE.MeshStandardMaterial({ color: pieceColors[idx], metalness: 0.1, roughness: 0.6 });
		modelGroup.add(new THREE.Mesh(piece.geometry, mat));
	});
	plateInfo.textContent = '';
	frameCameraToObject(modelGroup);
}

/**
 * Acomoda las piezas en camas. Se usa tanto para el preview como para el .3mf,
 * así lo que se descarga es exactamente lo que se ve en pantalla.
 */
function computePlates() {
	const bed = currentBed();
	const gap = Math.max(2, currentMargin());
	const items = lastPieces.map((piece, idx) => ({
		index: idx,
		w: piece.size.x,
		d: piece.size.y,
		h: piece.size.z,
	}));
	return { bed, ...packPieces(items, bed, gap) };
}

/** Vista 2: piezas acomodadas sobre una o más camas del tamaño elegido. */
function showPlates() {
	clearGroup(modelGroup);
	clearGroup(helperGroup);

	const { bed, plates, oversized } = computePlates();
	const plateGap = bed.x * 0.15;

	plates.forEach((plateItems, plateIdx) => {
		const originX = plateIdx * (bed.x + plateGap);
		const originY = 0;
		addBedHelper(originX, originY, bed, plateIdx + 1);

		for (const item of plateItems) {
			const piece = lastPieces[item.index];
			const mat = new THREE.MeshStandardMaterial({
				color: pieceColors[item.index], metalness: 0.1, roughness: 0.6,
			});
			// Las espigas se muestran en la orientación en la que se imprimen (paradas).
			const mesh = new THREE.Mesh(exportGeometryOf(piece), mat);

			if (item.rotated) mesh.rotation.z = Math.PI / 2;

			// Se apoya la pieza en su lugar midiendo el bounding box ya rotado:
			// evita tener que hacer la trigonometría a mano para cada orientación.
			mesh.position.set(0, 0, 0);
			mesh.updateMatrixWorld(true);
			const bb = new THREE.Box3().setFromObject(mesh);
			mesh.position.set(
				originX + item.x - bb.min.x,
				originY + item.y - bb.min.y,
				-bb.min.z
			);

			modelGroup.add(mesh);
		}
	});

	let msg = `${plates.length} cama(s) de ${Math.round(bed.x)}×${Math.round(bed.y)} mm.`;
	if (oversized.length) {
		msg += ` ${oversized.length} pieza(s) no entran en la cama y no se muestran (piezas ${oversized.map((i) => i + 1).join(', ')}).`;
	}
	plateInfo.textContent = msg;

	frameCameraToObject(helperGroup.children.length ? helperGroup : modelGroup);
}

function refreshView() {
	if (!lastPieces.length) return;
	btnAssembled.classList.toggle('active', currentView === 'assembled');
	btnPlates.classList.toggle('active', currentView === 'plates');
	if (currentView === 'assembled') showAssembled();
	else showPlates();
}

// ---------- helpers de estado UI ----------
function setStatus(text, kind) {
	statusEl.textContent = text || '';
	statusEl.className = 'status' + (kind ? ' ' + kind : '');
}

function currentBed() {
	return {
		x: parseFloat(bedXEl.value) || 0,
		y: parseFloat(bedYEl.value) || 0,
		z: parseFloat(bedZEl.value) || 0,
	};
}

function currentMargin() {
	return parseFloat(marginEl.value) || 0;
}

function updateGridPreview() {
	if (!currentGeometry) { gridPreview.textContent = ''; return; }
	try {
		const plan = planGrid(workingGeometry(), currentBed(), currentMargin(), planeOffsets);
		const { size, n } = plan;
		const total = n.x * n.y * n.z;

		if (total === 1) {
			gridPreview.textContent = `El modelo (${fmt(size.x)}×${fmt(size.y)}×${fmt(size.z)} mm) entra entero, sin necesidad de cortar.`;
		} else {
			gridPreview.textContent = `Modelo ${fmt(size.x)}×${fmt(size.y)}×${fmt(size.z)} mm → se corta en ${n.x}×${n.y}×${n.z} = hasta ${total} piezas.`;
		}
		if (total > 150) {
			gridPreview.textContent += ' Advertencia: son muchas piezas, el corte puede tardar bastante.';
		}

		buildPlaneSliders(n);
		// Los planos solo tienen sentido mientras se está configurando el corte.
		if (!lastPieces.length) drawCutPlanes(total > 1 ? plan : null);
	} catch (e) {
		gridPreview.textContent = '';
	}
}

function fmt(v) {
	return Math.round(v * 10) / 10;
}

// ---------- carga de archivo ----------
fileInput.addEventListener('change', async (e) => {
	const file = e.target.files[0];
	if (!file) return;
	currentFileName = file.name.replace(/\.stl$/i, '') || 'modelo';
	setStatus('Leyendo STL...', null);
	resultsEl.innerHTML = '';
	lastPieces = [];
	viewToggle.style.display = 'none';
	plateInfo.textContent = '';
	gridRotation = { x: 0, y: 0, z: 0 };
	planesList.dataset.signature = '';

	try {
		const buffer = await file.arrayBuffer();
		const loader = new STLLoader();
		let geometry = loader.parse(buffer);
		geometry.deleteAttribute('color');
		geometry = mergeVertices(geometry);
		geometry.computeVertexNormals();
		geometry.computeBoundingBox();

		currentGeometry = geometry;
		const size = new THREE.Vector3();
		geometry.boundingBox.getSize(size);
		modelInfo.textContent = `${file.name} — ${fmt(size.x)} × ${fmt(size.y)} × ${fmt(size.z)} mm`;

		showOriginalModel(geometry);
		updateGridPreview();
		cutButton.disabled = false;
		setStatus('Listo para cortar.', 'ok');
	} catch (err) {
		console.error(err);
		setStatus('No se pudo leer el archivo STL: ' + err.message, 'error');
		cutButton.disabled = true;
	}
});

// ---------- presets / inputs de cama ----------
preset.addEventListener('change', () => {
	if (preset.value === 'custom') return;
	const [x, y, z] = preset.value.split(',').map(Number);
	bedXEl.value = x;
	bedYEl.value = y;
	bedZEl.value = z;
	onSettingChanged();
});

[bedXEl, bedYEl, bedZEl, marginEl].forEach((el) => el.addEventListener('input', onSettingChanged));

btnAssembled.addEventListener('click', () => { currentView = 'assembled'; refreshView(); });
btnPlates.addEventListener('click', () => { currentView = 'plates'; refreshView(); });

/** Vuelve a la vista de configuración (modelo entero + planos) tras cambiar un parámetro. */
function backToSetup() {
	if (!currentGeometry) return;
	lastPieces = [];
	viewToggle.style.display = 'none';
	plateInfo.textContent = '';
	resultsEl.innerHTML = '';
	showOriginalModel(currentGeometry);
	updateGridPreview();
}

/**
 * Cualquier cambio de configuración invalida el corte anterior: si ya había piezas,
 * se vuelve a la vista de configuración en vez de dejar en pantalla un resultado
 * que ya no corresponde a los parámetros actuales.
 */
function onSettingChanged() {
	if (lastPieces.length) backToSetup();
	else updateGridPreview();
}

resetPlanesBtn.addEventListener('click', () => {
	planesList.querySelectorAll('input[type="range"]').forEach((s) => { s.value = '0'; });
	planesList.querySelectorAll('.plane-value').forEach((v) => { v.textContent = '0%'; });
	for (const axis of ['x', 'y', 'z']) planeOffsets[axis] = planeOffsets[axis].map(() => 0);
	onSettingChanged();
});

// --- sliders de inclinación de la grilla ---
const rotSliders = {};
for (const axis of ['x', 'y', 'z']) {
	const row = document.createElement('div');
	row.className = 'plane-row';

	const label = document.createElement('span');
	label.textContent = axis.toUpperCase();
	row.appendChild(label);

	const slider = document.createElement('input');
	slider.type = 'range';
	slider.min = '-90';
	slider.max = '90';
	slider.step = '1';
	slider.value = '0';
	row.appendChild(slider);

	const value = document.createElement('span');
	value.className = 'plane-value';
	value.textContent = '0°';
	row.appendChild(value);

	slider.addEventListener('input', () => {
		gridRotation[axis] = Number(slider.value);
		value.textContent = `${slider.value}°`;
		// Al inclinar cambia el bounding box, y con él cuántas piezas hacen falta:
		// hay que dejar que se reconstruyan los sliders de planos.
		planesList.dataset.signature = '';
		onSettingChanged();
	});

	rotSliders[axis] = { slider, value };
	rotList.appendChild(row);
}

resetRotBtn.addEventListener('click', () => {
	gridRotation = { x: 0, y: 0, z: 0 };
	for (const axis of ['x', 'y', 'z']) {
		rotSliders[axis].slider.value = '0';
		rotSliders[axis].value.textContent = '0°';
	}
	planesList.dataset.signature = '';
	onSettingChanged();
});

// ---------- corte ----------
cutButton.addEventListener('click', async () => {
	if (!currentGeometry) return;

	cutButton.disabled = true;
	resultsEl.innerHTML = '';

	const options = {
		bed: currentBed(),
		margin: currentMargin(),
		addPegs: addPegsEl.checked,
		pegDiameter: parseFloat(pegDiameterEl.value) || 10,
		pegLength: parseFloat(pegLengthEl.value) || 24,
		pegClearance: parseFloat(pegClearanceEl.value) || 0.2,
		pegMaxPerFace: parseInt(pegMaxPerFaceEl.value, 10) || 3,
		planeOffsets,
	};

	try {
		const pieces = await cutModel(workingGeometry(), options, ({ stage, done, total }) => {
			setStatus(`${stage}... ${done}/${total}`, null);
		});

		// Se cortó en el sistema rotado: hay que devolver las piezas al sistema
		// original del STL para que la vista "Ensamblado" tenga sentido.
		if (hasRotation()) {
			const inverse = gridQuaternion().clone().invert();
			for (const p of pieces) {
				p.geometry.applyQuaternion(inverse);
				p.geometry.computeBoundingBox();
				p.geometry.boundingBox.getSize(p.size);
			}
		}

		lastPieces = pieces;
		const parts = pieces.filter((p) => p.kind !== 'dowel');
		// Las espigas siempre en gris, para distinguirlas de las piezas del modelo.
		pieceColors = pieces.map((p, idx) =>
			p.kind === 'dowel' ? new THREE.Color(0x9aa0ab) : pieceColor(idx, parts.length)
		);

		const dowelCount = pieces.length - parts.length;
		let msg = `Listo: ${parts.length} pieza(s)` + (dowelCount ? ` + ${dowelCount} espiga(s).` : '.');

		const info = pieces.fragmentInfo;
		if (info && info.merged) {
			msg += ` Se fusionaron ${info.merged} fragmento(s) con su pieza vecina.`;
		}
		if (info && info.kept) {
			msg += ` ${info.kept} fragmento(s) quedaron sueltos porque al fusionarlos la pieza no entraba en la cama; probá mover el plano de corte cercano.`;
		}
		setStatus(msg, 'ok');
		viewToggle.style.display = pieces.length > 1 ? 'flex' : 'none';
		currentView = 'plates';
		refreshView();
		renderResults(pieces);
	} catch (err) {
		console.error(err);
		setStatus('Error al cortar el modelo: ' + err.message, 'error');
	} finally {
		cutButton.disabled = false;
	}
});

function renderResults(pieces) {
	resultsEl.innerHTML = '';

	const btn = document.createElement('button');
	btn.className = 'zip-btn';
	const label = () => `Descargar proyecto .3mf (${pieces.length} piezas)`;
	btn.textContent = label();
	btn.addEventListener('click', async () => {
		btn.disabled = true;
		btn.textContent = 'Generando 3MF...';
		try {
			const { bed, plates, oversized } = computePlates();
			const blob = await build3MF(plates, pieces, bed, exportGeometryOf, currentFileName);
			downloadBlob(blob, `${currentFileName}.3mf`);
			if (oversized.length) {
				setStatus(`3MF generado, pero ${oversized.length} pieza(s) no entran en la cama y quedaron afuera.`, 'error');
			}
		} catch (err) {
			console.error(err);
			setStatus('Error al generar el 3MF: ' + err.message, 'error');
		} finally {
			btn.disabled = false;
			btn.textContent = label();
		}
	});
	resultsEl.appendChild(btn);

	const list = document.createElement('ul');
	list.className = 'piece-list';

	pieces.forEach((piece, idx) => {
		const li = document.createElement('li');

		const swatch = document.createElement('span');
		swatch.className = 'swatch';
		swatch.style.background = '#' + pieceColors[idx].getHexString();
		li.appendChild(swatch);

		const name = document.createElement('span');
		name.className = 'piece-name';
		name.textContent = piece.kind === 'dowel'
			? `Espiga — Ø${fmt(piece.size.x)} × ${fmt(piece.size.z)} mm`
			: `Pieza ${idx + 1} — ${fmt(piece.size.x)}×${fmt(piece.size.y)}×${fmt(piece.size.z)} mm`;
		li.appendChild(name);
		list.appendChild(li);
	});

	resultsEl.appendChild(list);
}
