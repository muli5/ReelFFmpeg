import { readFile, writeFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import pkg from "@napi-rs/canvas";
const { createCanvas, GlobalFonts, loadImage } = pkg;
import ffmpegStatic from "ffmpeg-static";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { execFileSync } from "node:child_process";

const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

GlobalFonts.registerFromPath(
	path.resolve("assets/fonts/Tajawal-Regular.ttf"),
	"Tajawal",
);
GlobalFonts.registerFromPath(
	path.resolve("assets/fonts/Cinzel-SemiBold.ttf"),
	"Cinzel",
);

async function main() {
	const audioPath = path.resolve("output/hazElTrabajo.mp3");
	const alignmentPath = path.resolve("output/hazElTrabajo.alignment.json");
	const scriptPath = path.resolve("scripts/hazElTrabajo.md");
	const outputPath = path.resolve("output/hazElTrabajo.mp4");

	if (!existsSync(audioPath) || !existsSync(alignmentPath)) {
		console.error(
			"Faltan archivos de audio o alineación en output/. Ejecuta 'npm run make' primero.",
		);
		process.exit(1);
	}

	// Leer título y subtítulo dinámicamente desde el Front Matter de essay1.md
	let scriptTitle = "La leyenda de Anastasia";
	let scriptSubtitle = "Los últimos Romanov · 1918";

	if (existsSync(scriptPath)) {
		const rawScript = await readFile(scriptPath, "utf-8");
		const match = rawScript.match(FRONT_MATTER);
		if (match) {
			const frontMatterContent = match[1];
			const titleMatch = frontMatterContent.match(/^title:\s*(.+)$/m);
			const subtitleMatch = frontMatterContent.match(/^subtitle:\s*(.+)$/m);
			if (titleMatch) scriptTitle = titleMatch[1].trim();
			if (subtitleMatch) scriptSubtitle = subtitleMatch[1].trim();
		}
	}

	// 1. Cargar datos de alineación
	const alignmentRaw = await readFile(alignmentPath, "utf-8");
	const alignment = JSON.parse(alignmentRaw);

	const chars = alignment.characters || [];
	const startTimes = alignment.characterStartTimesSeconds || [];
	const endTimes = alignment.characterEndTimesSeconds || [];

	// Agrupar caracteres en palabras
	const words = [];
	let currentWord = null;
	chars.forEach((char, i) => {
		if (/\s/.test(char)) {
			currentWord = null;
			return;
		}
		if (!currentWord) {
			currentWord = { word: "", start: startTimes[i], end: endTimes[i] };
			words.push(currentWord);
		}
		currentWord.word += char;
		currentWord.end = endTimes[i];
	});

	// Agrupar palabras en frases cortas de hasta 3 palabras para los subtítulos
	const groups = [];
	let currentGroup = [];
	words.forEach((w) => {
		currentGroup.push(w);
		if (currentGroup.length === 3 || /[.,;:!?…]$/.test(w.word)) {
			groups.push(currentGroup);
			currentGroup = [];
		}
	});
	if (currentGroup.length > 0) groups.push(currentGroup);

	const audioStats = await readFile(audioPath);
	const audioDuration = audioStats.length / 16000;

	const width = 1080;
	const height = 1920;
	const fps = 30;
	const totalFrames = Math.ceil(audioDuration * fps);

	// --- Imágenes superiores ---
	const IMAGE_AREA_HEIGHT = 1151; // alto de la zona de imágenes (960 = mitad exacta)
	const CROSSFADE = 0.6; // segundos de fundido entre imágenes
	const IMAGES_DIR = path.resolve("assets/images");

	const imageFiles = existsSync(IMAGES_DIR)
		? (await readdir(IMAGES_DIR))
				.filter((f) => /\.(jpe?g|png|webp)$/i.test(f))
				.sort()
		: [];
	const images = await Promise.all(
		imageFiles.map((f) => loadImage(path.join(IMAGES_DIR, f))),
	);
	console.log(`Imágenes cargadas: ${images.length}`);

	// Cortes: reparto equitativo, ajustado al final de oración más cercano
	const sentenceEnds = words
		.filter((w) => /[.!?…]$/.test(w.word))
		.map((w) => w.end);
	const boundaries = [0];
	for (let k = 1; k < images.length; k++) {
		const ideal = (audioDuration * k) / images.length;
		let snapped = ideal;
		let bestDiff = 3; // solo ajusta si hay un final de oración a menos de 3 s
		for (const t of sentenceEnds) {
			const d = Math.abs(t - ideal);
			if (d < bestDiff) {
				bestDiff = d;
				snapped = t;
			}
		}
		boundaries.push(Math.max(snapped, boundaries[k - 1] + 1));
	}
	boundaries.push(audioDuration);

	function drawPanningImage(context, img, progress, alpha) {
		// Cubre el alto de la zona y deja siempre al menos 15% de recorrido horizontal
		const scale = Math.max(
			IMAGE_AREA_HEIGHT / img.height,
			(width * 1.15) / img.width,
		);
		const sw = width / scale;
		const sh = IMAGE_AREA_HEIGHT / scale;
		const sx = (img.width - sw) * progress;
		const sy = (img.height - sh) / 2;
		context.globalAlpha = alpha;
		context.drawImage(img, sx, sy, sw, sh, 0, 0, width, IMAGE_AREA_HEIGHT);
		context.globalAlpha = 1;
	}

	console.log(
		"Extrayendo muestras de audio PCM para las barras de frecuencia...",
	);

	// Extraer PCM en bruto usando ffmpeg para analizar amplitudes reales por fotograma
	const pcmBuffer = execFileSync(
		ffmpegStatic,
		[
			"-v",
			"error",
			"-i",
			audioPath,
			"-f",
			"f32le",
			"-ac",
			"1",
			"-ar",
			"44100",
			"pipe:1",
		],
		{ maxBuffer: 1024 * 1024 * 1024 },
	);

	const samples = new Float32Array(
		pcmBuffer.buffer,
		pcmBuffer.byteOffset,
		pcmBuffer.byteLength / Float32Array.BYTES_PER_ELEMENT,
	);

	console.log(
		`Iniciando renderizado de vídeo (${totalFrames} fotogramas a ${fps} fps)...`,
	);

	const ffmpegArgs = [
		"-f",
		"rawvideo",
		"-pix_fmt",
		"rgba",
		"-s",
		`${width}x${height}`,
		"-framerate",
		`${fps}`,
		"-i",
		"pipe:0",
		"-i",
		audioPath,
		"-c:v",
		"libx264",
		"-crf",
		"20",
		"-pix_fmt",
		"yuv420p",
		"-c:a",
		"aac",
		"-t",
		`${audioDuration}`,
		"-y",
		outputPath,
	];

	const ffmpegProcess = spawn(ffmpegStatic, ffmpegArgs, {
		stdio: ["pipe", "inherit", "inherit"],
	});

	const SAMPLE_RATE = 44100;
	const BANDS = 24;
	const BAR_GAP = 8;
	const FFT_SIZE = 2048;
	const MIN_HZ = 80;
	const MAX_HZ = 8000;
	const DYNAMIC_RANGE_DB = 50;
	const DECAY = 0.82;

	const GOLD = "#E3C27A";
	const CREAM = "#EFE6D2";
	const NIGHT = "rgba(10, 12, 28, 0.85)";

	function magnitudes(frame) {
		const n = frame.length;
		const re = Float64Array.from(frame);
		const im = new Float64Array(n);
		for (let i = 1, j = 0; i < n; i++) {
			let bit = n >> 1;
			for (; j & bit; bit >>= 1) j ^= bit;
			j ^= bit;
			if (i < j) {
				[re[i], re[j]] = [re[j], re[i]];
				[im[i], im[j]] = [im[j], im[i]];
			}
		}
		for (let len = 2; len <= n; len <<= 1) {
			const angle = (-2 * Math.PI) / len;
			for (let i = 0; i < n; i += len) {
				for (let k = 0; k < len / 2; k++) {
					const wr = Math.cos(angle * k);
					const wi = Math.sin(angle * k);
					const a = i + k;
					const b = a + len / 2;
					const tr = re[b] * wr - im[b] * wi;
					const ti = re[b] * wi + im[b] * wr;
					re[b] = re[a] - tr;
					im[b] = im[a] - ti;
					re[a] += tr;
					im[a] += ti;
				}
			}
		}
		const mags = new Float64Array(n / 2);
		for (let i = 0; i < n / 2; i++) mags[i] = Math.hypot(re[i], im[i]);
		return mags;
	}

	function bandEdges() {
		const binHz = SAMPLE_RATE / FFT_SIZE;
		return Array.from({ length: BANDS + 1 }, (_, i) =>
			Math.round((MIN_HZ * (MAX_HZ / MIN_HZ) ** (i / BANDS)) / binHz),
		);
	}

	function analyzeFrames(audioSamples, frameCount) {
		const window = Float64Array.from(
			{ length: FFT_SIZE },
			(_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1)),
		);
		const edges = bandEdges();
		const frameBuf = new Float64Array(FFT_SIZE);

		const decibels = [];
		for (let f = 0; f < frameCount; f++) {
			const start = Math.round((f * SAMPLE_RATE) / fps) - FFT_SIZE / 2;
			for (let i = 0; i < FFT_SIZE; i++) {
				frameBuf[i] = (audioSamples[start + i] ?? 0) * window[i];
			}
			const mags = magnitudes(frameBuf);
			decibels.push(
				Array.from({ length: BANDS }, (_, b) => {
					const lo = edges[b];
					const hi = Math.max(edges[b + 1], lo + 1);
					let sum = 0;
					for (let i = lo; i < hi; i++) sum += mags[i];
					return 20 * Math.log10(sum / (hi - lo) + 1e-9);
				}),
			);
		}

		const sorted = decibels.flat().sort((a, b) => a - b);
		const peak = sorted[Math.floor(sorted.length * 0.995)] ?? 0;
		let previous = new Array(BANDS).fill(0);
		return decibels.map((bands) => {
			previous = bands.map((db, b) => {
				const level = Math.min(
					1,
					Math.max(0, (db - (peak - DYNAMIC_RANGE_DB)) / DYNAMIC_RANGE_DB),
				);
				return Math.max(level ** 1.5, previous[b] * DECAY);
			});
			return previous;
		});
	}

	function drawMirroredBars(context, levels, box) {
		const barCount = BANDS * 2;
		const barWidth = (box.width - BAR_GAP * (barCount - 1)) / barCount;
		const centerY = box.y + box.height / 2;
		const maxHalf = box.height / 2 - 24;
		const minHalf = barWidth / 2;

		context.fillStyle = GOLD;
		context.shadowColor = GOLD;
		context.shadowBlur = 18;

		for (let i = 0; i < barCount; i++) {
			const band = i < BANDS ? BANDS - 1 - i : i - BANDS;
			const half = minHalf + levels[band] * (maxHalf - minHalf);
			context.beginPath();
			context.roundRect(
				box.x + i * (barWidth + BAR_GAP),
				centerY - half,
				barWidth,
				half * 2,
				barWidth / 2,
			);
			context.fill();
		}

		context.shadowBlur = 0;
	}

	const frameLevels = analyzeFrames(samples, totalFrames);
	const vizBox = { x: 60, y: 1230, width: width - 120, height: 420 };

	const canvas = createCanvas(width, height);
	const ctx = canvas.getContext("2d");

	// 2. Bucle de renderizado por cada fotograma
	for (let frame = 0; frame < totalFrames; frame++) {
		const time = frame / fps;

		const levels = frameLevels[frame] ?? new Array(BANDS).fill(0);

		// Fondo con degradado vertical: 70% oscuro (#2C0F12) abajo y transición al claro (#6B1E23) arriba
		const bgGradient = ctx.createLinearGradient(0, height, 0, 0);
		bgGradient.addColorStop(0, "#2C0F12"); // Color base (abajo)
		bgGradient.addColorStop(0.6, "#2C0F12"); // Mantiene el 70% inferior con el tono oscuro
		bgGradient.addColorStop(1, "#6B1E23"); // Termina con el tono claro en el 30% superior

		ctx.fillStyle = bgGradient;
		ctx.fillRect(0, 0, width, height);

		if (images.length > 0) {
			let idx = boundaries.findIndex(
				(b, i) => time >= b && time < boundaries[i + 1],
			);
			if (idx === -1) idx = images.length - 1;

			const segStart = boundaries[idx];
			const segDur = boundaries[idx + 1] - segStart;
			const local = time - segStart;
			const progress = Math.min(1, local / segDur);

			if (idx > 0 && local < CROSSFADE) {
				drawPanningImage(ctx, images[idx - 1], 1, 1);
				drawPanningImage(ctx, images[idx], progress, local / CROSSFADE);
			} else {
				drawPanningImage(ctx, images[idx], progress, 1);
			}

			// Degradado para fundir la imagen con el fondo
			const fadeH = 150;
			const fade = ctx.createLinearGradient(
				0,
				IMAGE_AREA_HEIGHT - fadeH,
				0,
				IMAGE_AREA_HEIGHT,
			);
			fade.addColorStop(0, "rgba(44, 15, 18, 0)");
			fade.addColorStop(1, "rgba(44, 15, 18, 1)");
			ctx.fillStyle = fade;
			ctx.fillRect(0, IMAGE_AREA_HEIGHT - fadeH, width, fadeH);
		}

		// Dibujar Título y Subtítulo dinámicos extraídos de essay1.md
		// Degradado oscuro arriba para que el título se lea sobre la imagen
		const topFade = ctx.createLinearGradient(0, 0, 0, 380);
		topFade.addColorStop(0, "rgba(10, 5, 8, 0.6)");
		topFade.addColorStop(1, "rgba(10, 5, 8, 0)");
		ctx.fillStyle = topFade;
		ctx.fillRect(0, 0, width, 380);

		// Título y subtítulo arriba, sobre la imagen
		ctx.shadowColor = "rgba(0, 0, 0, 0.7)";
		ctx.shadowBlur = 24;
		ctx.textAlign = "center";

		ctx.fillStyle = "#f3e7c4";
		ctx.font = "bold 70px Cinzel, sans-serif";
		ctx.fillText(scriptTitle, width / 2, 170);

		ctx.fillStyle = "#d1b99a";
		ctx.font = "italic 40px sans-serif";
		ctx.fillText(scriptSubtitle, width / 2, 240);
		ctx.shadowBlur = 0;

		// Barra de progreso: se ilumina conforme avanza el video
		const videoProgress = Math.min(1, frame / (totalFrames - 1));
		const pX = 54;
		const pY = 1180;
		const pW = width - 108;
		const pH = 8;

		ctx.save();
		ctx.globalAlpha = 1;
		ctx.shadowBlur = 0;

		// Pista apagada
		ctx.fillStyle = "rgba(227, 194, 122, 0.3)";
		ctx.fillRect(pX, pY - pH / 2, pW, pH);

		// Parte iluminada, con brillo
		ctx.shadowColor = "#E3C27A";
		ctx.shadowBlur = 16;
		ctx.fillStyle = "#E3C27A";
		ctx.fillRect(pX, pY - pH / 2, Math.max(pH, pW * videoProgress), pH);

		ctx.restore();

		// Dibujar las 48 barras en espejo (24 por lado) con análisis FFT
		drawMirroredBars(ctx, levels, vizBox);

		// Dibujar Subtítulos sincronizados palabra por palabra
		const activeGroup = groups.find(
			(g) => time >= g[0].start && time <= g[g.length - 1].end + 0.3,
		);
		if (activeGroup) {
			ctx.font = "800 64px Tajawal, sans-serif";
			ctx.textAlign = "center";

			// Coordenada Y donde dejaste tu subtítulo (por ejemplo, 600 o más abajo según prefieras)
			const subY = 1700; // O el valor de Y que estés usando actualmente

			// Medir el ancho total del grupo para alinear las palabras una al lado de la otra
			// O iterar dibujando cada palabra con su propio color según el tiempo 'time'
			const wordsWithMetrics = activeGroup.map((w) => {
				const text = w.word + " ";
				const metrics = ctx.measureText(text);
				return {
					word: w,
					text,
					width: metrics.width,
					start: w.start,
					end: w.end,
				};
			});

			const sumWidth = wordsWithMetrics.reduce(
				(acc, item) => acc + item.width,
				0,
			);
			let startX = (width - sumWidth) / 2;

			wordsWithMetrics.forEach((item) => {
				// Determinar si la palabra actual está siendo pronunciada en este fotograma
				const isHighlighted = time >= item.start && time <= item.end;

				// Sombra o trazo negro para legibilidad
				ctx.lineWidth = 8;
				ctx.strokeStyle = "#000000";
				ctx.strokeText(item.text, startX + item.width / 2, subY);

				// Si está activa, se ilumina con blanco brillante o dorado intenso; si no, color tenue
				ctx.fillStyle = isHighlighted ? "#d1b99a" : "#ffffff";
				ctx.fillText(item.text, startX + item.width / 2, subY);

				startX += item.width;
			});
		}

		// Enviar fotograma al proceso de FFmpeg en bruto (RGBA)
		const imgData = ctx.getImageData(0, 0, width, height);
		if (!ffmpegProcess.stdin.write(imgData.data)) {
			await once(ffmpegProcess.stdin, "drain");
		}
	}

	ffmpegProcess.stdin.end();
	await once(ffmpegProcess, "close");

	console.log(
		`¡Vídeo generado con éxito y sincronizado con el audio en: ${outputPath}!`,
	);
}

main().catch((err) => {
	console.error("Error al renderizar el vídeo:", err);
	process.exit(1);
});
