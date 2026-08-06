// cutter.js
// Motor de corte: parte la geometría del STL en una grilla que entra en la cama
// de la impresora, y agrega conectores cilíndricos (espiga/agujero) en los cortes
// internos para que las piezas encastren al reensamblar (estilo "Plug" de PrusaSlicer).

import * as THREE from 'three';
import { Evaluator, Brush, ADDITION, SUBTRACTION, INTERSECTION } from 'three-bvh-csg';
import { MeshBVH, acceleratedRaycast } from 'three-mesh-bvh';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { computeGrid, shiftedBoundaries, candidateGrid, selectSpread } from './geometryMath.js';

// Holgura axial en el fondo de cada barreno: la espiga nunca debe "hacer tope"
// contra el fondo antes de que las dos caras se toquen.
const BOTTOM_GAP = 0.5;

// Raycast acelerado por BVH: el test de "punto dentro del sólido" lanza muchos
// rayos, y sin esto sería inviable en mallas densas. Si una geometría no tiene
// boundsTree, la librería cae automáticamente al raycast normal de three.js.
THREE.Mesh.prototype.raycast = acceleratedRaycast;

const evaluator = new Evaluator();
evaluator.attributes = ['position', 'normal'];
evaluator.useGroups = false;
// El splitter basado en triangulación de Delaunay es bastante más robusto que el
// legacy ante triángulos finos y cortes casi tangentes (que es justo lo que produce
// una malla orgánica). Solo existe en versiones nuevas de la librería, así que se
// activa condicionalmente.
if ('useCDTClipping' in evaluator) {
	evaluator.useCDTClipping = true;
}

function yieldToUI() {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

function boxBrush(minV, maxV) {
	const size = new THREE.Vector3().subVectors(maxV, minV);
	const center = new THREE.Vector3().addVectors(minV, maxV).multiplyScalar(0.5);
	const geo = new THREE.BoxGeometry(
		Math.max(size.x, 1e-3),
		Math.max(size.y, 1e-3),
		Math.max(size.z, 1e-3)
	);
	const brush = new Brush(geo);
	brush.position.copy(center);
	brush.updateMatrixWorld();
	return brush;
}

// Cilindro ya posicionado en coordenadas del modelo (sin transform pendiente),
// para poder fusionar varios en una sola geometría antes de operar con CSG.
function cylinderGeometry(center, axis, radius, length) {
	const geo = new THREE.CylinderGeometry(radius, radius, length, 24, 1);
	if (axis === 'x') geo.rotateZ(Math.PI / 2);
	else if (axis === 'z') geo.rotateX(Math.PI / 2);
	geo.translate(center.x, center.y, center.z);
	// CylinderGeometry duplica vértices en la costura y en las tapas; soldarlos
	// deja una malla two-manifold, que es lo que la librería de CSG requiere.
	return mergeVertices(geo);
}

// Fusiona varios cilindros disjuntos en un único Brush. Al no tocarse entre sí,
// una simple fusión de buffers ya es un sólido válido de varias componentes —
// no hace falta encadenar uniones CSG (que es justo lo que degradaba la malla).
function mergedBrush(geometries) {
	const merged = mergeGeometries(geometries, false);
	const brush = new Brush(merged);
	brush.updateMatrixWorld();
	return brush;
}

// Umbral para considerar que una celda no tiene NADA (ruido numérico del CSG).
// Es a propósito microscópico: todo lo que tenga volumen real se conserva y, si
// es muy chico, se fusiona con la pieza vecina en vez de descartarse. Descartar
// perdería material del modelo sin avisar.
const EMPTY_VOLUME_MM3 = 1e-3;

// Una celda cuyo volumen sea menor a esta fracción de la celda más grande se
// considera un fragmento: una lengüeta o esquirla que no tiene sentido imprimir
// suelta, porque la grilla divide el bounding box y el modelo no lo llena.
const FRAGMENT_RATIO = 0.12;

// Volumen aproximado de una malla cerrada mediante la suma de tetraedros con signo.
function approxVolume(geometry) {
	const pos = geometry.attributes.position;
	const index = geometry.index;
	if (!pos) return 0;

	const a = new THREE.Vector3();
	const b = new THREE.Vector3();
	const c = new THREE.Vector3();
	let vol = 0;

	const triCount = index ? index.count / 3 : pos.count / 3;
	for (let t = 0; t < triCount; t++) {
		const i0 = index ? index.getX(t * 3) : t * 3;
		const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
		const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
		a.fromBufferAttribute(pos, i0);
		b.fromBufferAttribute(pos, i1);
		c.fromBufferAttribute(pos, i2);
		vol += a.dot(b.clone().cross(c)) / 6;
	}
	return vol;
}

function cellVolume(geometry) {
	if (!geometry.attributes.position || geometry.attributes.position.count < 3) return 0;
	return Math.abs(approxVolume(geometry));
}

/**
 * Fusiona los fragmentos (celdas con muy poco volumen) con una pieza vecina, para
 * que no queden lengüetas sueltas imposibles de imprimir y encastrar.
 *
 * Se procesan de menor a mayor, y solo se fusiona si la pieza resultante SIGUE
 * entrando en la cama: si no, el fragmento se deja como estaba (mejor una pieza
 * fea que una que no se puede imprimir).
 *
 * @returns {{merged:number, kept:number}} cuántos se fusionaron y cuántos no
 */
async function mergeFragments(grid, n, bed, margin, onProgress) {
	const volumes = new Map();
	let largest = 0;

	for (let i = 0; i < n.x; i++)
		for (let j = 0; j < n.y; j++)
			for (let k = 0; k < n.z; k++) {
				const brush = grid[i][j][k];
				if (!brush) continue;
				const v = cellVolume(brush.geometry);
				volumes.set(`${i},${j},${k}`, v);
				if (v > largest) largest = v;
			}

	const threshold = largest * FRAGMENT_RATIO;
	const fragments = [...volumes.entries()]
		.filter(([, v]) => v < threshold)
		.sort((a, b) => a[1] - b[1])
		.map(([key]) => key.split(',').map(Number));

	const limit = {
		x: Math.max(1, bed.x - margin),
		y: Math.max(1, bed.y - margin),
		z: Math.max(1, bed.z - margin),
	};

	let merged = 0;
	let kept = 0;

	for (const [i, j, k] of fragments) {
		const brush = grid[i][j][k];
		if (!brush) continue; // ya se lo llevó otra fusión

		const neighbours = [
			[i - 1, j, k], [i + 1, j, k],
			[i, j - 1, k], [i, j + 1, k],
			[i, j, k - 1], [i, j, k + 1],
		].filter(([a, b, c]) =>
			a >= 0 && a < n.x && b >= 0 && b < n.y && c >= 0 && c < n.z && grid[a][b][c]
		);

		// Se prueba primero con el vecino más grande: es el que más probablemente
		// comparta una cara real con el fragmento.
		neighbours.sort((p, q) =>
			(volumes.get(q.join(',')) || 0) - (volumes.get(p.join(',')) || 0)
		);

		let done = false;
		for (const [a, b, c] of neighbours) {
			const union = evaluator.evaluate(grid[a][b][c], brush, ADDITION);
			union.geometry.computeBoundingBox();
			const size = new THREE.Vector3();
			union.geometry.boundingBox.getSize(size);

			if (size.x > limit.x || size.y > limit.y || size.z > limit.z) continue;

			grid[a][b][c] = union;
			grid[i][j][k] = null;
			volumes.set(`${a},${b},${c}`,
				(volumes.get(`${a},${b},${c}`) || 0) + (volumes.get(`${i},${j},${k}`) || 0));
			volumes.delete(`${i},${j},${k}`);
			merged++;
			done = true;
			break;
		}

		if (!done) kept++;
		if (onProgress) onProgress({ stage: 'Fusionando fragmentos', done: merged + kept, total: fragments.length });
		await yieldToUI();
	}

	return { merged, kept };
}

// El bbox de corte se agranda un poco para que las caras exteriores de la grilla
// queden estrictamente afuera de la superficie del modelo (evita artefactos de
// coplanaridad en el CSG).
const BBOX_PAD = 0.5;

/**
 * Calcula la grilla de corte sin cortar todavía: cuántas piezas hacen falta y
 * dónde cae cada plano. La UI lo usa para el preview en vivo, y cutModel lo
 * reutiliza para no duplicar el cálculo.
 * @param {{x:number[],y:number[],z:number[]}} [planeOffsets]  desplazamiento de
 *        cada plano interior, en [-1, 1] (0 = equidistante).
 */
export function planGrid(geometry, bed, margin, planeOffsets) {
	geometry.computeBoundingBox();
	const bbox = geometry.boundingBox.clone();
	const size = new THREE.Vector3();
	bbox.getSize(size);
	const { n, usable } = computeGrid({ x: size.x, y: size.y, z: size.z }, bed, margin);

	const minP = bbox.min.clone().addScalar(-BBOX_PAD);
	const maxP = bbox.max.clone().addScalar(BBOX_PAD);

	const boundaries = {
		x: shiftedBoundaries(minP.x, maxP.x, n.x, planeOffsets?.x),
		y: shiftedBoundaries(minP.y, maxP.y, n.y, planeOffsets?.y),
		z: shiftedBoundaries(minP.z, maxP.z, n.z, planeOffsets?.z),
	};

	return { bbox, size, n, usable, boundaries, minP, maxP };
}

// Tres direcciones arbitrarias, ninguna alineada a los ejes de corte, para evitar
// casos límite (rayo pasando justo por una arista o vértice). Se vota por mayoría:
// si un rayo da un resultado raro por una imperfección puntual de la malla, los
// otros dos lo corrigen.
const TEST_DIRS = [
	new THREE.Vector3(0.577, 0.577, 0.577).normalize(),
	new THREE.Vector3(-0.371, 0.813, 0.447).normalize(),
	new THREE.Vector3(0.689, -0.253, -0.679).normalize(),
];

function isInsideMesh(testMesh, point) {
	let inside = 0;
	for (const dir of TEST_DIRS) {
		const raycaster = new THREE.Raycaster(point, dir, 0, 1e6);
		raycaster.firstHitOnly = false;
		const hits = raycaster.intersectObject(testMesh, false);
		if ((hits.length % 2) === 1) inside++;
	}
	return inside >= 2;
}

/**
 * Verifica que TODO el volumen del agujero (no solo su centro en el plano de corte)
 * quede dentro del sólido. Se muestrean las dos puntas del cilindro y un anillo de
 * puntos radiales en tres alturas. Cerca de bordes o superficies inclinadas el centro
 * puede estar "adentro" mientras el resto del barreno sale por la pared: ahí no se
 * puede poner conector.
 */
function socketFullyInside(testMesh, axisKey, planePos, c1, c2, radius, halfLen) {
	const axisDir = axisVector(axisKey);
	const [u, v] = inPlaneBasis(axisKey);
	const base = axisPoint(axisKey, planePos, c1, c2);
	const r = radius * 1.05; // un pelo más ancho, para dejar pared alrededor del agujero

	const points = [];
	for (const along of [-halfLen, 0, halfLen]) {
		const center = base.clone().addScaledVector(axisDir, along);
		points.push(center);
		points.push(center.clone().addScaledVector(u, r));
		points.push(center.clone().addScaledVector(u, -r));
		points.push(center.clone().addScaledVector(v, r));
		points.push(center.clone().addScaledVector(v, -r));
	}

	return points.every((p) => isInsideMesh(testMesh, p));
}

function axisVector(axisKey) {
	if (axisKey === 'x') return new THREE.Vector3(1, 0, 0);
	if (axisKey === 'y') return new THREE.Vector3(0, 1, 0);
	return new THREE.Vector3(0, 0, 1);
}

function inPlaneBasis(axisKey) {
	if (axisKey === 'x') return [new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)];
	if (axisKey === 'y') return [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 0, 1)];
	return [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0)];
}

/**
 * Corta `geometry` en una grilla que entra en `bed`, agregando conectores opcionales.
 * @param {THREE.BufferGeometry} geometry  geometría del STL ya cargada (mm)
 * @param {object} options
 * @param {{x:number,y:number,z:number}} options.bed  volumen imprimible (mm)
 * @param {number} options.margin  margen de seguridad (mm)
 * @param {boolean} options.addPegs
 * @param {number} options.pegDiameter   diámetro nominal de la espiga (mm)
 * @param {number} options.pegLength     largo total de la espiga (mm); entra la mitad de cada lado
 * @param {number} options.pegClearance  holgura radial del agujero respecto de la espiga (mm)
 * @param {number} options.pegMaxPerFace máximo de espigas por cara de corte
 * @param {(info:{stage:string,done:number,total:number})=>void} onProgress
 * @returns {Promise<Array<{kind:string,geometry:THREE.BufferGeometry,size:THREE.Vector3}>>}
 */
export async function cutModel(geometry, options, onProgress) {
	const { n, boundaries } = planGrid(geometry, options.bed, options.margin, options.planeOffsets);

	if (n.x === 1 && n.y === 1 && n.z === 1) {
		const g = geometry.clone();
		g.computeBoundingBox();
		const s = new THREE.Vector3();
		g.boundingBox.getSize(s);
		return [{ kind: 'part', i: 0, j: 0, k: 0, geometry: g, size: s }];
	}

	const xB = boundaries.x;
	const yB = boundaries.y;
	const zB = boundaries.z;

	const modelBrush = new Brush(geometry);
	modelBrush.updateMatrixWorld();

	const totalCells = n.x * n.y * n.z;
	let done = 0;

	/** @type {(Brush|null)[][][]} */
	const grid = [];
	for (let i = 0; i < n.x; i++) {
		grid[i] = [];
		for (let j = 0; j < n.y; j++) {
			grid[i][j] = [];
			for (let k = 0; k < n.z; k++) {
				const cellBrush = boxBrush(
					new THREE.Vector3(xB[i], yB[j], zB[k]),
					new THREE.Vector3(xB[i + 1], yB[j + 1], zB[k + 1])
				);
				const result = evaluator.evaluate(modelBrush, cellBrush, INTERSECTION);
				// Solo se descarta lo que está realmente vacío (ruido del CSG).
				// Lo chico pero real se conserva y después se fusiona con un vecino.
				grid[i][j][k] = cellVolume(result.geometry) > EMPTY_VOLUME_MM3 ? result : null;
				done++;
				if (onProgress) onProgress({ stage: 'Cortando piezas', done, total: totalCells });
				await yieldToUI();
			}
		}
	}

	// Las lengüetas y esquirlas se absorben ANTES de calcular conectores: así no se
	// intenta poner una espiga en una unión que ya dejó de existir.
	const fragmentInfo = await mergeFragments(grid, n, options.bed, options.margin, onProgress);

	let dowels = [];
	if (options.addPegs) {
		dowels = await addConnectors(grid, n, xB, yB, zB, geometry, options, onProgress);
	}

	const pieces = [];
	for (let i = 0; i < n.x; i++) {
		for (let j = 0; j < n.y; j++) {
			for (let k = 0; k < n.z; k++) {
				const brush = grid[i][j][k];
				if (!brush) continue;

				// El CSG deja vértices duplicados sobre las líneas de corte; soldarlos
				// cierra micro-fisuras y deja un STL más limpio para el slicer.
				let geo = brush.geometry;
				try {
					geo = mergeVertices(geo);
					geo.computeVertexNormals();
				} catch (e) {
					geo = brush.geometry;
				}

				geo.computeBoundingBox();
				const pieceSize = new THREE.Vector3();
				geo.boundingBox.getSize(pieceSize);
				pieces.push({ kind: 'part', i, j, k, geometry: geo, size: pieceSize });
			}
		}
	}

	// Las espigas van al final de la lista, como piezas sueltas para imprimir aparte.
	pieces.push(...dowels);
	pieces.fragmentInfo = fragmentInfo;
	return pieces;
}

async function addConnectors(grid, n, xB, yB, zB, originalGeometry, opts, onProgress) {
	const radius = opts.pegDiameter / 2;
	const socketRadius = radius + opts.pegClearance;

	// OJO: el material DEBE ser DoubleSide. El raycast de three.js descarta las caras
	// traseras cuando el material es FrontSide (el default), así que un rayo lanzado
	// desde AFUERA del modelo no contaba la cara de entrada y sí la de salida: 1 impacto,
	// número impar, y el test de paridad concluía "está adentro". Resultado: espigas
	// colocadas en el aire, y sus agujeros restados fuera de la pieza vecina.
	const testMesh = new THREE.Mesh(
		originalGeometry,
		new THREE.MeshBasicMaterial({ side: THREE.DoubleSide })
	);
	if (!originalGeometry.boundsTree) {
		originalGeometry.boundsTree = new MeshBVH(originalGeometry);
	}
	testMesh.updateMatrixWorld();

	const axes = [
		{ key: 'x', count: n.x, b: xB, b1: yB, b2: zB },
		{ key: 'y', count: n.y, b: yB, b1: xB, b2: zB },
		{ key: 'z', count: n.z, b: zB, b1: xB, b2: yB },
	];

	// Geometría de la espiga y del barreno:
	//   - la espiga es un cilindro suelto de diámetro nominal y largo `pegLength`
	//   - el agujero se resta a AMBAS piezas: un único cilindro centrado en el plano
	//     de corte, de largo pegLength + holgura de fondo, con radio = nominal + holgura.
	//     Como cada pieza ocupa solo su lado del plano, cada una queda con un barreno
	//     de profundidad pegLength/2 + holgura.
	const pegLength = opts.pegLength;
	const halfLen = pegLength / 2;
	const socketLength = pegLength + 2 * BOTTOM_GAP;

	// ---- Fase 1: elegir posiciones (sin tocar todavía las mallas) ----
	/** @type {Map<string, THREE.BufferGeometry[]>} */
	const socketsByPiece = new Map();
	/** @type {Array<{geometry: THREE.BufferGeometry, axis: string}>} */
	const dowels = [];

	const pushSocket = (cell, geo) => {
		const key = cell.join(',');
		if (!socketsByPiece.has(key)) socketsByPiece.set(key, []);
		socketsByPiece.get(key).push(geo);
	};

	let totalInterfaces = 0;
	for (const ax of axes) totalInterfaces += Math.max(0, ax.count - 1) * (ax.b1.length - 1) * (ax.b2.length - 1);
	let doneInterfaces = 0;

	for (const axis of axes) {
		for (let idx = 0; idx < axis.count - 1; idx++) {
			const planePos = axis.b[idx + 1];

			for (let a = 0; a < axis.b1.length - 1; a++) {
				for (let b = 0; b < axis.b2.length - 1; b++) {
					const [lo, hi] = neighborCells(axis.key, idx, a, b);
					doneInterfaces++;
					if (onProgress) onProgress({ stage: 'Calculando conectores', done: doneInterfaces, total: totalInterfaces });

					if (!grid[lo[0]][lo[1]][lo[2]] || !grid[hi[0]][hi[1]][hi[2]]) {
						await yieldToUI();
						continue;
					}

					// Candidatos sobre la cara, dejando pared suficiente en el borde.
					const edgeMargin = socketRadius + Math.max(3, socketRadius);
					const candidates = candidateGrid(
						axis.b1[a], axis.b1[a + 1],
						axis.b2[b], axis.b2[b + 1],
						edgeMargin
					).filter((p) => socketFullyInside(
						testMesh, axis.key, planePos, p.c1, p.c2,
						socketRadius, halfLen + BOTTOM_GAP
					));

					// De los válidos, hasta N bien separados entre sí.
					const minDist = Math.max(3 * socketRadius, 2 * socketRadius + 5);
					const chosen = selectSpread(candidates, opts.pegMaxPerFace, minDist);

					for (const p of chosen) {
						const center = axisPoint(axis.key, planePos, p.c1, p.c2);
						const socket = cylinderGeometry(center, axis.key, socketRadius, socketLength);
						pushSocket(lo, socket);
						pushSocket(hi, socket.clone());

						dowels.push({
							geometry: cylinderGeometry(center, axis.key, radius, pegLength),
							axis: axis.key,
						});
					}
					await yieldToUI();
				}
			}
		}
	}

	// ---- Fase 2: perforar, una sola operación CSG por pieza ----
	// Encadenar una operación booleana por cada agujero degrada la malla
	// (cada resultado de CSG se vuelve entrada del siguiente) y termina
	// produciendo caras rotas en el STL exportado.
	let doneCsg = 0;
	for (const [key, sockets] of socketsByPiece) {
		const [i, j, k] = key.split(',').map(Number);
		const brush = grid[i][j][k];
		if (!brush || !sockets.length) continue;

		grid[i][j][k] = evaluator.evaluate(brush, mergedBrush(sockets), SUBTRACTION);
		doneCsg++;
		if (onProgress) onProgress({ stage: 'Perforando agujeros', done: doneCsg, total: socketsByPiece.size });
		await yieldToUI();
	}

	// ---- Fase 3: las espigas se devuelven como piezas sueltas ----
	// `geometry` está en coordenadas del modelo (para verlas encastradas en la vista
	// "Ensamblado"), y `printGeometry` es la misma espiga parada en el origen, que es
	// como conviene imprimirla: sin soportes y con el diámetro bien redondo.
	const printGeometry = cylinderGeometry(new THREE.Vector3(0, 0, 0), 'z', radius, pegLength);

	return dowels.map((d) => ({
		kind: 'dowel',
		axis: d.axis,
		geometry: d.geometry,
		printGeometry,
		size: new THREE.Vector3(opts.pegDiameter, opts.pegDiameter, pegLength),
	}));
}

function neighborCells(axisKey, idx, a, b) {
	if (axisKey === 'x') return [[idx, a, b], [idx + 1, a, b]];
	if (axisKey === 'y') return [[a, idx, b], [a, idx + 1, b]];
	return [[a, b, idx], [a, b, idx + 1]];
}

function axisPoint(axisKey, along, c1, c2) {
	if (axisKey === 'x') return new THREE.Vector3(along, c1, c2);
	if (axisKey === 'y') return new THREE.Vector3(c1, along, c2);
	return new THREE.Vector3(c1, c2, along);
}
