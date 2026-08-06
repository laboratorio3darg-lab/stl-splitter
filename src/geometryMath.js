// geometryMath.js
// Funciones puras (sin dependencias de three.js) para calcular la grilla de corte
// y elegir dónde van las espigas. Se pueden testear con Node directamente.

/**
 * Calcula cuántas piezas hacen falta por eje para que el modelo entre en la cama.
 * @param {{x:number,y:number,z:number}} size  tamaño del modelo (mm)
 * @param {{x:number,y:number,z:number}} bed   tamaño imprimible de la cama (mm)
 * @param {number} margin  margen de seguridad a restar de la cama (mm)
 */
export function computeGrid(size, bed, margin) {
	const usable = {
		x: Math.max(1, bed.x - margin),
		y: Math.max(1, bed.y - margin),
		z: Math.max(1, bed.z - margin),
	};
	const n = {
		x: Math.max(1, Math.ceil(size.x / usable.x)),
		y: Math.max(1, Math.ceil(size.y / usable.y)),
		z: Math.max(1, Math.ceil(size.z / usable.z)),
	};
	return { n, usable };
}

/** Divide [min, max] en `count` segmentos iguales y devuelve los `count+1` límites. */
export function computeBoundaries(min, max, count) {
	const boundaries = [];
	const step = (max - min) / count;
	for (let i = 0; i <= count; i++) boundaries.push(min + step * i);
	return boundaries;
}

// Cuánto se puede correr un plano de corte respecto de su posición equidistante,
// como fracción del ancho de una rebanada. Con 0.4 dos planos vecinos nunca se
// cruzan ni se tocan: en el peor caso quedan a 0.2 rebanadas de distancia.
export const MAX_PLANE_SHIFT = 0.4;

/**
 * Como computeBoundaries, pero corriendo cada plano interior según `offsets`.
 * @param {number[]} offsets  un valor por plano interior, en el rango [-1, 1];
 *                            0 = equidistante, ±1 = corrido al máximo permitido.
 */
export function shiftedBoundaries(min, max, count, offsets) {
	const boundaries = computeBoundaries(min, max, count);
	if (!offsets || count < 2) return boundaries;

	const slice = (max - min) / count;
	for (let i = 1; i < count; i++) {
		const raw = offsets[i - 1];
		if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
		const clamped = Math.max(-1, Math.min(1, raw));
		boundaries[i] += clamped * MAX_PLANE_SHIFT * slice;
	}
	return boundaries;
}

/**
 * Genera una grilla densa de posiciones candidatas sobre una cara de corte.
 * Después se filtran las que no caen dentro del sólido y se eligen unas pocas
 * bien separadas con `selectSpread`.
 */
export function candidateGrid(min1, max1, min2, max2, margin, steps = 9) {
	const lo1 = min1 + margin, hi1 = max1 - margin;
	const lo2 = min2 + margin, hi2 = max2 - margin;

	// Cara demasiado chica para respetar el margen: se prueba solo el centro.
	if (hi1 <= lo1 || hi2 <= lo2) {
		return [{ c1: (min1 + max1) / 2, c2: (min2 + max2) / 2 }];
	}

	const pts = [];
	for (let i = 0; i < steps; i++) {
		const t1 = steps === 1 ? 0.5 : i / (steps - 1);
		for (let j = 0; j < steps; j++) {
			const t2 = steps === 1 ? 0.5 : j / (steps - 1);
			pts.push({ c1: lo1 + (hi1 - lo1) * t1, c2: lo2 + (hi2 - lo2) * t2 });
		}
	}
	return pts;
}

/**
 * Elige hasta `maxCount` puntos lo más separados posible entre sí (farthest-point
 * sampling), arrancando por el más cercano al centro. Descarta los que queden a
 * menos de `minDist` de otro ya elegido, así no se amontonan.
 */
export function selectSpread(points, maxCount, minDist) {
	if (!points.length || maxCount < 1) return [];

	const cx = points.reduce((s, p) => s + p.c1, 0) / points.length;
	const cy = points.reduce((s, p) => s + p.c2, 0) / points.length;

	let seed = points[0];
	let seedDist = Infinity;
	for (const p of points) {
		const d = (p.c1 - cx) ** 2 + (p.c2 - cy) ** 2;
		if (d < seedDist) { seedDist = d; seed = p; }
	}

	const chosen = [seed];
	while (chosen.length < maxCount) {
		let best = null;
		let bestDist = -1;
		for (const p of points) {
			let nearest = Infinity;
			for (const c of chosen) {
				nearest = Math.min(nearest, Math.hypot(p.c1 - c.c1, p.c2 - c.c2));
			}
			if (nearest > bestDist) { bestDist = nearest; best = p; }
		}
		if (!best || bestDist < minDist) break;
		chosen.push(best);
	}
	return chosen;
}
