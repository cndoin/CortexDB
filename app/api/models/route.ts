import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { NextResponse } from "next/server";
import { isLocalWrite } from "@/app/lib/local-write";
import { getService } from "@/app/lib/service";
import {
  EMBEDDING_MODEL, LOCAL_EMBEDDING_MODELS, MULTILINGUAL_EMBEDDING_MODEL, embeddingDevice,
  embeddingModelFiles, embeddingModelKey, isLocalEmbeddingModel, loadNeuralEmbedder, supportsNativeNeuralRuntime,
  type EmbeddingDtype, type LocalEmbeddingModel,
} from "@/src/engine/embedder";

export const dynamic = "force-dynamic";

const runtime = globalThis as typeof globalThis & { __cortexModelLoading?: boolean };

function modelDirectory(): string {
  return resolve(process.env.CORTEXDB_MODEL_DIR ?? "models");
}

function available(model: LocalEmbeddingModel, dtype: EmbeddingDtype): boolean {
  return embeddingModelFiles(dtype)
    .every((file) => existsSync(resolve(modelDirectory(), model, file)));
}

function modelStatus() {
  const service = getService();
  const device = embeddingDevice(process.env.CORTEXDB_EMBEDDING_DEVICE);
  const models = (Object.keys(LOCAL_EMBEDDING_MODELS) as LocalEmbeddingModel[]).flatMap((model) =>
    (["q8", "q4"] as const).flatMap((dtype) => {
      const installed = available(model, dtype);
      if (dtype === "q4" && model !== MULTILINGUAL_EMBEDDING_MODEL && !installed) return [];
      return [{
        model, dimensions: LOCAL_EMBEDDING_MODELS[model].dimensions, dtype, device,
        available: installed, key: embeddingModelKey(model, dtype, device),
      }];
    }),
  );
  const activeModel = service.activeEmbeddingModel ?? null;
  return {
    ...models[0],
    models,
    activeModel,
    active: activeModel !== null,
    runtimeSupported: supportsNativeNeuralRuntime(),
    busy: Boolean(runtime.__cortexModelLoading),
    cached: service.store.embeddingStats().by_model,
  };
}

const noCache = { "Cache-Control": "no-store" };

export function GET() {
  return NextResponse.json(modelStatus(), { headers: noCache });
}

export async function POST(request: Request) {
  if (!isLocalWrite(request, "application/json")) {
    return NextResponse.json({ error: "Expected a same-origin JSON request." }, { status: 415 });
  }
  const body = await request.json().catch(() => null);
  if (body?.action !== "enable" && body?.action !== "disable") {
    return NextResponse.json({ error: "Choose enable or disable." }, { status: 400 });
  }
  const model = body.model ?? EMBEDDING_MODEL;
  const dtype = body.dtype ?? "q8";
  if (body.action === "enable" && !isLocalEmbeddingModel(model)) {
    return NextResponse.json({ error: "Choose a supported local model." }, { status: 400 });
  }
  if (body.action === "enable" && !supportsNativeNeuralRuntime()) {
    return NextResponse.json({ error: "The bundled ONNX runtime does not support Intel macOS. Lexical retrieval remains available.", runtimeSupported: false }, { status: 409 });
  }
  if (runtime.__cortexModelLoading) {
    return NextResponse.json({ error: "The model is warming up. Refresh its status shortly." }, { status: 409 });
  }
  const service = getService();
  if (body.action === "disable") {
    service.disableEmbedder();
  } else if (isLocalEmbeddingModel(model)) {
    if (dtype !== "q8" && dtype !== "q4") return NextResponse.json({ error: "Choose q8 or q4." }, { status: 400 });
    const device = embeddingDevice(process.env.CORTEXDB_EMBEDDING_DEVICE);
    if (service.activeEmbeddingModel !== embeddingModelKey(model, dtype, device)) {
      if (!available(model, dtype)) return NextResponse.json({ error: "The local model files are missing." }, { status: 409 });
      runtime.__cortexModelLoading = true;
      const directory = modelDirectory();
      try {
        const embedder = await loadNeuralEmbedder({ model, dtype, device, cacheDir: directory, localModelDir: directory, allowRemote: false });
        await service.useEmbedder(embedder);
      } catch {
        return NextResponse.json({ error: "The local ONNX model could not be loaded or run." }, { status: 500 });
      } finally {
        runtime.__cortexModelLoading = false;
      }
    }
  }
  return NextResponse.json(modelStatus(), { headers: noCache });
}
