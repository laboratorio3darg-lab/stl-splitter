// layout.js
// Acomoda las piezas cortadas sobre una o más camas de impresión.
// Usa "shelf packing" (first-fit decreasing height): ordena las piezas de más
// profunda a menos, y las va apoyando en estantes horizontales. No es un packing
// óptimo, pero es rápido, predecible y suficiente para previsualizar cuántas
// camas hacen falta.
// Funciones puras, sin three.js, para poder testearlas con Node.

/**
 * @param {Array<{index:number,w:number,d:number,h:number}>} items  footprint de cada pieza (mm)
 * @param {{x:number,y:number,z:number}} bed  volumen imprimible (mm)
 * @param {number} gap  separación entre piezas (mm)
 * @returns {{plates: Array<Array<{index:number,x:number,y:number,w:number,d:number,rotated:boolean}>>, oversized: number[]}}
 */
export function packPieces(items, bed, gap = 5) {
	const plates = [];
	const oversized = [];

	const list = items.map((it) => ({ ...it, rotated: false }));

	// Si no entra tal cual pero sí girada 90°, se rota.
	for (const it of list) {
		const fitsAsIs = it.w <= bed.x && it.d <= bed.y;
		const fitsRotated = it.d <= bed.x && it.w <= bed.y;
		if (!fitsAsIs && fitsRotated) {
			it.rotated = true;
			const tmp = it.w;
			it.w = it.d;
			it.d = tmp;
		}
	}

	list.sort((a, b) => (b.d - a.d) || (b.w - a.w));

	for (const it of list) {
		if (it.w > bed.x || it.d > bed.y || it.h > bed.z) {
			oversized.push(it.index);
			continue;
		}

		let placed = false;
		for (const plate of plates) {
			if (tryPlace(plate, it, bed, gap)) { placed = true; break; }
		}

		if (!placed) {
			const plate = { shelves: [], items: [] };
			tryPlace(plate, it, bed, gap);
			plates.push(plate);
		}
	}

	return { plates: plates.map((p) => p.items), oversized };
}

function tryPlace(plate, it, bed, gap) {
	// 1) ¿entra en algún estante ya abierto?
	for (const shelf of plate.shelves) {
		if (it.d <= shelf.depth && shelf.cursorX + it.w <= bed.x) {
			it.x = shelf.cursorX;
			it.y = shelf.y;
			shelf.cursorX += it.w + gap;
			plate.items.push(it);
			return true;
		}
	}

	// 2) si no, se abre un estante nuevo arriba del último
	const last = plate.shelves[plate.shelves.length - 1];
	const newY = last ? last.y + last.depth + gap : 0;
	if (newY + it.d > bed.y) return false;

	it.x = 0;
	it.y = newY;
	plate.shelves.push({ y: newY, depth: it.d, cursorX: it.w + gap });
	plate.items.push(it);
	return true;
}
