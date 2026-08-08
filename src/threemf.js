// threemf.js
// Escribe un proyecto .3mf multi-cama compatible con Bambu Studio / Orca Slicer.
//
// Un .3mf es un ZIP con XML adentro. El 3MF "estándar" solo guarda geometría; Bambu
// y Orca extienden el formato con archivos propios (Metadata/model_settings.config)
// donde se declara qué objeto va en qué cama. Además, las camas no son archivos
// separados: viven todas en un mismo espacio de coordenadas, ordenadas en una grilla.
//
// Layout de camas (PartPlate de BambuStudio):
//   cols   = round(sqrt(n))  (con +1 si sqrt quedó por encima del redondeo)
//   stride = tamaño de cama * 1.2   (LOGICAL_PART_PLATE_GAP = 1/5)
//   origen de la cama i = (col * strideX, -row * strideY), con row,col = divmod(i, cols)
// Es decir: las columnas van hacia +X y las filas hacia -Y.
//
// Referencias: BambuStudio src/slic3r/GUI/PartPlate.{hpp,cpp} y la implementación
// de m-esm/bambu-3mf-export (MIT), que ya está validada contra Bambu Studio.

// JSZip se carga con un <script> clásico en index.html (queda en window.JSZip) en vez
// de por import map: la build ESM que publican los CDNs viene partida en trozos que se
// piden entre sí, y eso complica servirla desde una carpeta local.

const PLATE_GAP_RATIO = 1.2; // 1 + LOGICAL_PART_PLATE_GAP (1/5)

function getJSZip() {
	const JSZip = globalThis.JSZip;
	if (!JSZip) {
		throw new Error('No se cargó JSZip; revisá el <script> de vendor/jszip en index.html');
	}
	return JSZip;
}

/** Columnas de la grilla de camas: replica compute_colum_count() de PartPlate.hpp */
export function plateCols(n) {
	if (n <= 0) return 1;
	const v = Math.sqrt(n);
	const r = Math.floor(v + 0.5); // round() de C++: mitad hacia arriba
	return v > r ? r + 1 : Math.max(1, r);
}

/** Origen (esquina inferior-izquierda) de la cama `index` en el espacio de la escena. */
export function plateOrigin(index, cols, bed) {
	const row = Math.floor(index / cols);
	const col = index % cols;
	return {
		x: col * bed.x * PLATE_GAP_RATIO,
		y: -row * bed.y * PLATE_GAP_RATIO,
	};
}

function uuid() {
	if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
	return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
		const r = (Math.random() * 16) | 0;
		return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
	});
}

function xmlEscape(value) {
	return String(value)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

/** Nombres de cama seguros como nombre de archivo (Bambu los usa para los .gcode). */
function safePlateName(name) {
	return String(name).replace(/[<>:/\\|?*"]/g, '_');
}

/**
 * Devuelve {positions: Float32Array, indices: Uint32Array} de una geometría,
 * aplicando rotación de 90° sobre Z si hace falta, y trasladándola para que su
 * bounding box arranque en (targetX, targetY, 0).
 */
function bakePiece(geometry, rotated, targetX, targetY) {
	const src = geometry.getAttribute('position');
	const count = src.count;
	const pos = new Float32Array(count * 3);

	for (let i = 0; i < count; i++) {
		const x = src.getX(i);
		const y = src.getY(i);
		const z = src.getZ(i);
		if (rotated) {
			// rotación de 90° sobre Z: (x, y) -> (-y, x)
			pos[i * 3] = -y;
			pos[i * 3 + 1] = x;
		} else {
			pos[i * 3] = x;
			pos[i * 3 + 1] = y;
		}
		pos[i * 3 + 2] = z;
	}

	let minX = Infinity, minY = Infinity, minZ = Infinity;
	for (let i = 0; i < count; i++) {
		if (pos[i * 3] < minX) minX = pos[i * 3];
		if (pos[i * 3 + 1] < minY) minY = pos[i * 3 + 1];
		if (pos[i * 3 + 2] < minZ) minZ = pos[i * 3 + 2];
	}

	const dx = targetX - minX;
	const dy = targetY - minY;
	const dz = -minZ; // apoyada sobre la cama
	for (let i = 0; i < count; i++) {
		pos[i * 3] += dx;
		pos[i * 3 + 1] += dy;
		pos[i * 3 + 2] += dz;
	}

	let indices;
	if (geometry.index) {
		indices = geometry.index.array;
	} else {
		indices = new Uint32Array(count);
		for (let i = 0; i < count; i++) indices[i] = i;
	}

	return { positions: pos, indices, vertexCount: count };
}

// Decimales de las coordenadas. 3 = precisión de micrón, muy por debajo de lo que
// resuelve cualquier impresora FDM (~0.05 mm). Bajarlo de 6 a 3 recorta como un
// tercio del tamaño del archivo sin ninguna pérdida práctica.
const COORD_DECIMALS = 3;

// Cada cuántas líneas se juntan los fragmentos de texto. Sin esto el array crece a
// millones de strings sueltos y el costo de memoria se dispara.
const CHUNK_LINES = 4096;

/**
 * Escribe el <mesh> de una pieza dentro de `parts` (un array de fragmentos de texto).
 *
 * NO devuelve un string: en modelos grandes el XML completo supera el largo máximo
 * de un string de JavaScript (~512 MB) y el navegador tira "Invalid string length".
 * Acumulando fragmentos y armando después un Blob se esquiva ese límite, porque el
 * Blob vive fuera del heap de JS.
 */
function writeMeshXml(parts, { positions, indices, vertexCount }) {
	const buffer = [];
	const flush = () => {
		if (buffer.length) { parts.push(buffer.join('')); buffer.length = 0; }
	};

	parts.push('   <mesh>\n    <vertices>\n');
	for (let i = 0; i < vertexCount; i++) {
		buffer.push(
			'     <vertex x="', positions[i * 3].toFixed(COORD_DECIMALS),
			'" y="', positions[i * 3 + 1].toFixed(COORD_DECIMALS),
			'" z="', positions[i * 3 + 2].toFixed(COORD_DECIMALS), '"/>\n'
		);
		if (buffer.length >= CHUNK_LINES) flush();
	}
	flush();

	parts.push('    </vertices>\n    <triangles>\n');
	for (let i = 0; i + 2 < indices.length; i += 3) {
		buffer.push(
			'     <triangle v1="', indices[i],
			'" v2="', indices[i + 1],
			'" v3="', indices[i + 2], '"/>\n'
		);
		if (buffer.length >= CHUNK_LINES) flush();
	}
	flush();

	parts.push('    </triangles>\n   </mesh>\n');
}

/**
 * Construye el .3mf.
 * @param {Array} plates  salida de packPieces(): array de camas, cada una con items
 *                        {index, x, y, w, d, rotated} en coordenadas locales de la cama
 * @param {Array} pieces  piezas cortadas (se usa exportGeometryOf para la geometría)
 * @param {{x:number,y:number,z:number}} bed
 * @param {(g:any)=>THREE.BufferGeometry} geometryOf
 * @param {string} projectName
 * @returns {Promise<Blob>}
 */
export async function build3MF(plates, pieces, bed, geometryOf, projectName) {
	const cols = plateCols(plates.length);

	// El modelo se arma como una lista de fragmentos de texto que después se
	// convierte en Blob, para no chocar con el largo máximo de un string.
	const modelParts = [];
	const buildItems = [];
	const settingsObjects = [];
	const plateBlocks = [];

	modelParts.push(
		'<?xml version="1.0" encoding="UTF-8"?>\n' +
		'<model unit="millimeter" xml:lang="en-US" ' +
		'xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" ' +
		'xmlns:BambuStudio="http://schemas.bambulab.com/package/2021" ' +
		'xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" ' +
		'requiredextensions="p">\n' +
		' <metadata name="Application">STL-Splitter</metadata>\n' +
		' <metadata name="BambuStudio:3mfVersion">1</metadata>\n' +
		` <metadata name="Title">${xmlEscape(projectName)}</metadata>\n` +
		' <resources>\n'
	);

	let objectId = 2; // Bambu arranca los ids de objeto en 2

	plates.forEach((plateItems, plateIdx) => {
		const origin = plateOrigin(plateIdx, cols, bed);
		const instances = [];

		for (const item of plateItems) {
			const piece = pieces[item.index];
			const baked = bakePiece(
				geometryOf(piece),
				item.rotated,
				origin.x + item.x,
				origin.y + item.y
			);

			modelParts.push(`  <object id="${objectId}" p:UUID="${uuid()}" type="model">\n`);
			writeMeshXml(modelParts, baked);
			modelParts.push('  </object>\n');

			buildItems.push(
				`  <item objectid="${objectId}" p:UUID="${uuid()}" transform="1 0 0 0 1 0 0 0 1 0 0 0" printable="1"/>`
			);

			const label = piece.kind === 'dowel' ? `espiga_${item.index + 1}` : `pieza_${item.index + 1}`;
			settingsObjects.push(
				`  <object id="${objectId}">\n` +
				`    <metadata key="name" value="${xmlEscape(label)}"/>\n` +
				`    <metadata key="extruder" value="1"/>\n` +
				`  </object>`
			);

			instances.push(
				'    <model_instance>\n' +
				`      <metadata key="object_id" value="${objectId}"/>\n` +
				'      <metadata key="instance_id" value="0"/>\n' +
				'    </model_instance>'
			);

			objectId++;
		}

		plateBlocks.push(
			'  <plate>\n' +
			`    <metadata key="plater_id" value="${plateIdx + 1}"/>\n` +
			`    <metadata key="plater_name" value="${xmlEscape(safePlateName(`Cama ${plateIdx + 1}`))}"/>\n` +
			'    <metadata key="locked" value="false"/>\n' +
			`${instances.join('\n')}\n` +
			'  </plate>'
		);
	});

	// Cierre del modelo: los <item> del build son pocos y livianos, así que se
	// pueden juntar sin riesgo.
	modelParts.push(
		' </resources>\n' +
		` <build p:UUID="${uuid()}">\n` + buildItems.join('\n') + '\n </build>\n' +
		'</model>\n'
	);

	const modelBlob = new Blob(modelParts, { type: 'application/xml' });

	const modelSettings =
		'<?xml version="1.0" encoding="UTF-8"?>\n<config>\n' +
		settingsObjects.join('\n') + '\n' +
		plateBlocks.join('\n') + '\n</config>\n';

	const contentTypes =
		'<?xml version="1.0" encoding="UTF-8"?>\n' +
		'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n' +
		' <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\n' +
		' <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>\n' +
		' <Default Extension="png" ContentType="image/png"/>\n</Types>\n';

	const rels =
		'<?xml version="1.0" encoding="UTF-8"?>\n' +
		'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n' +
		' <Relationship Target="/3D/3dmodel.model" Id="rel-1" ' +
		'Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>\n</Relationships>\n';

	const sliceInfo =
		'<?xml version="1.0" encoding="UTF-8"?>\n<config>\n  <header>\n' +
		'    <header_item key="X-BBL-Client-Type" value="slicer"/>\n' +
		'    <header_item key="X-BBL-Client-Version" value="01.10.00.89"/>\n' +
		'  </header>\n</config>\n';

	const JSZip = getJSZip();
	const zip = new JSZip();
	zip.file('[Content_Types].xml', contentTypes);
	zip.file('_rels/.rels', rels);
	zip.file('3D/3dmodel.model', modelBlob);
	zip.file('Metadata/model_settings.config', modelSettings);
	zip.file('Metadata/slice_info.config', sliceInfo);

	return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
}

export function downloadBlob(blob, filename) {
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url;
	a.download = filename;
	document.body.appendChild(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/**
 * Geometría que hay que exportar de una pieza. Las espigas traen una versión
 * "parada" aparte, que es la orientación en la que conviene imprimirlas.
 */
export function exportGeometryOf(piece) {
	return piece.printGeometry || piece.geometry;
}
