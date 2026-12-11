import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { NextResponse } from "next/server";
import { isLocalWrite } from "@/app/lib/local-write";
import { getService } from "@/app/lib/service";
import { EMBEDDING_DIMENSIONS, EMBEDDING_DTYPE, EMBEDDING_MODEL, loadNeuralEmbedder } from "@/src/engine/embedder";

export const dynamic = "force-dynamic";

const runtime = globalThis as typeof globalThis & { __cortexModelLoading?: boolean };

function modelDirectory(): string {
  return resolve(process.env.CORTEXDB_MODEL_DIR ?? "models");
}

function available(): boolean {
  return ["config.json", "tokenizer.json", "tokenizer_config.json", "onnx/model_quantized.onnx"]
    .every((file) => existsSync(resolve(modelDirectory(), EMBEDDING_MODEL, file)));
}

function modelStatus() {
  const service = getService();
  return {
    model: EMBEDDING_MODEL,
    dimensions: EMBEDDING_DIMENSIONS,
    dtype: EMBEDDING_DTYPE,
    available: available(),
    active: service.usesNeuralSeeds && !runtime.__cortexModelLoading,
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
  if (runtime.__cortexModelLoading) {
    return NextResponse.json({ error: "The model is warming up. Refresh its status shortly." }, { status: 409 });
  }
  const service = getService();
  if (body.action === "disable") {
    service.disableEmbedder();
  } else if (!service.usesNeuralSeeds) {
    if (!available()) return NextResponse.json({ error: "The local model files are missing." }, { status: 409 });
    runtime.__cortexModelLoading = true;
    const directory = modelDirectory();
    try {
      const embedder = await loadNeuralEmbedder({ cacheDir: directory, localModelDir: directory, allowRemote: false });
      await service.useEmbedder(embedder);
    } catch {
      return NextResponse.json({ error: "The local ONNX model could not be loaded or run." }, { status: 500 });
    } finally {
      runtime.__cortexModelLoading = false;
    }
  }
  return NextResponse.json(modelStatus(), { headers: noCache });
}
