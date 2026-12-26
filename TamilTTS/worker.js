// Loads the voice and makes the speech, away from the page so the page stays responsive.
const VOICES = {
  siddhant: { cache: "paradee-ta-1", size: 34806740, parts: ["model/paradee.bin"], ids: t => t.paradee },
  kokoro: { cache: "kokoro-ta-1", size: 163301719, parts: [0, 1, 2, 3].map(i => `model/kokoro-${i}.bin`), ids: t => t.ids },
};

async function voiceFile({ cache: name, size, parts }) {
  const cache = await caches.open(name).catch(() => null);
  const all = new Uint8Array(size);
  let at = 0, fresh = false;
  for (const url of parts) {
    let r = await cache?.match(url);
    if (!r) {
      fresh = true;
      r = await fetch(url);
      if (!r.ok) throw new Error(`download failed (${r.status})`);
    }
    const start = at, reader = r.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      all.set(value, at);
      at += value.length;
      if (fresh) postMessage({ kind: "download", part: at / size });
    }
    if (fresh) await cache?.put(url, new Response(all.slice(start, at))).catch(() => {});
  }
  if (at !== size) throw new Error("the voice file is incomplete");
  return { all, fresh };
}

onmessage = async ({ data: { voice, engine, threads } }) => {
  try {
    const gpu = engine === "webgpu";
    if (gpu && !(await navigator.gpu?.requestAdapter())) throw new Error("this browser gives no access to the graphics chip");
    const ort = await import(gpu ? "./ort/ort.webgpu.min.mjs" : "./ort/ort.wasm.min.mjs");
    ort.env.wasm.wasmPaths = new URL("ort/", location.href).href;
    ort.env.wasm.numThreads = threads;
    ort.env.logLevel = "error";
    let t = performance.now();
    const { all, fresh } = await voiceFile(VOICES[voice]);
    const download = fresh ? (performance.now() - t) / 1000 : null;
    const text = await (await fetch("model/text2.json")).json();
    const style = new Float32Array(await (await fetch("model/style.bin")).arrayBuffer());

    postMessage({ kind: "status", text: "Starting the voice" });
    t = performance.now();
    const session = await ort.InferenceSession.create(all, { executionProviders: [engine], graphOptimizationLevel: "all" });
    const say = async i => {
      const ids = VOICES[voice].ids(text[i]), start = performance.now();
      const out = await session.run({
        input_ids: new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length]),
        ...(voice === "kokoro" ? { style: new ort.Tensor("float32", style.slice(i * 256, i * 256 + 256), [1, 256]) }
          : { voice: new ort.Tensor("int64", BigInt64Array.of(3n), [1]) }), // 3 is Siddhant
        speed: new ort.Tensor("float32", Float32Array.of(1), [1]),
      });
      return { audio: new Float32Array(await out.waveform.getData()), took: (performance.now() - start) / 1000 };
    };
    await say(1); // the first run is always slower, so it counts as part of starting
    const load = (performance.now() - t) / 1000;
    for (let i = 0; i < text.length; i++) {
      postMessage({ kind: "status", text: `Making sentence ${i + 1} of ${text.length}` });
      const piece = await say(i);
      postMessage({ kind: "piece", ...piece }, [piece.audio.buffer]);
    }
    postMessage({ kind: "done", load, download });
  } catch (e) {
    postMessage({ kind: "error", text: String(e?.message ?? e) });
  }
};
