// main.js — entry point: UI, preview 3D y orquestación del corte.

import * as THREE from 'three';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';

import { planGrid, cutModel } from './cutter.js';
import { packPieces } from './layout.js';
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
		const { size, n } = planGrid(currentGeometry.clone(), currentBed(), currentMargin());
		const total = n.x * n.y * n.z;
		if (total === 1) {
			gridPreview.textContent = `El modelo (${fmt(size.x)}×${fmt(size.y)}×${fmt(size.z)} mm) entra entero, sin necesidad de cortar.`;
		} else {
			gridPreview.textContent = `Modelo ${fmt(size.x)}×${fmt(size.y)}×${fmt(size.z)} mm → se va a cortar en ${n.x}×${n.y}×${n.z} = ${total} piezas.`;
		}
		if (total > 150) {
			gridPreview.textContent += ' Advertencia: son muchas piezas, el corte puede tardar bastante.';
		}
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
	updateGridPreview();
});

[bedXEl, bedYEl, bedZEl, marginEl].forEach((el) => el.addEventListener('input', updateGridPreview));

btnAssembled.addEventListener('click', () => { currentView = 'assembled'; refreshView(); });
btnPlates.addEventListener('click', () => { currentView = 'plates'; refreshView(); });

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
	};

	try {
		const geometryForCut = currentGeometry.clone();
		const pieces = await cutModel(geometryForCut, options, ({ stage, done, total }) => {
			setStatus(`${stage}... ${done}/${total}`, null);
		});

		lastPieces = pieces;
		const parts = pieces.filter((p) => p.kind !== 'dowel');
		// Las espigas siempre en gris, para distinguirlas de las piezas del modelo.
		pieceColors = pieces.map((p, idx) =>
			p.kind === 'dowel' ? new THREE.Color(0x9aa0ab) : pieceColor(idx, parts.length)
		);

		const dowelCount = pieces.length - parts.length;
		setStatus(
			`Listo: ${parts.length} pieza(s)` + (dowelCount ? ` + ${dowelCount} espiga(s).` : '.'),
			'ok'
		);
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
