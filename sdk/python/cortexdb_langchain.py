"""Optional LangChain retrieval and LangGraph nodes for the CortexDB REST client."""

from typing import Any, Literal

from langchain_core.callbacks import CallbackManagerForRetrieverRun
from langchain_core.documents import Document
from langchain_core.retrievers import BaseRetriever
from langchain_core.runnables import RunnableConfig
from pydantic import Field

from cortexdb import Client


class CortexRetriever(BaseRetriever):
    """Read-only retrieval. Credentials stay in the client and out of documents."""

    client: Client = Field(exclude=True, repr=False)
    top_k: int = Field(default=10, ge=1)
    topic: str | None = None
    session_id: str | None = None
    include_insufficient: bool = False

    def retrieve_with_evidence(self, query: str) -> dict[str, Any]:
        scope = {key: value for key, value in (("topic", self.topic), ("session_id", self.session_id))
                 if value is not None}
        result = self.client.search(query, top_k=self.top_k, **scope)
        verdict = result["answerability"]["verdict"]
        documents = []
        if verdict != "INSUFFICIENT" or self.include_insufficient:
            for hit in result["ranked"]:
                documents.append(Document(
                    id=hit["id"], page_content=hit["content"],
                    metadata={**{key: hit[key] for key in ("id", "score", "via", "valid_from", "memory_type")},
                              "verdict": verdict, "as_of": result["as_of"]},
                ))
        return {"documents": documents, "answerability": result["answerability"]}

    def _get_relevant_documents(self, query: str, *, run_manager: CallbackManagerForRetrieverRun) -> list[Document]:
        return self.retrieve_with_evidence(query)["documents"]


def retrieval_node(retriever: CortexRetriever, *, scope: Literal["thread", "fixed"] = "thread"):
    """Build a LangGraph node. Missing thread IDs never widen a scoped lookup."""
    if scope not in ("thread", "fixed"):
        raise ValueError("Use thread or fixed scope")

    def retrieve(state: dict[str, Any], config: RunnableConfig) -> dict[str, Any]:
        active = retriever
        if scope == "thread":
            thread = config.get("configurable", {}).get("thread_id")
            if not isinstance(thread, str) or not thread.strip():
                raise ValueError("Set configurable.thread_id for per-thread memory")
            if retriever.session_id is not None and retriever.session_id != thread:
                raise ValueError("thread_id differs from the pinned memory session")
            active = retriever.model_copy(update={"session_id": thread})
        return active.retrieve_with_evidence(state["query"])

    return retrieve

def review_node(client: Client, *, topic: str | None = None):
    """Queue a proposed observation. Persist its UUID in the graph state before calling."""

    def submit(state: dict[str, Any], config: RunnableConfig) -> dict[str, Any]:
        candidate = state["candidate"]
        receipt = client.submit_candidate(
            candidate["content"], candidate["request_id"], topic=topic, provenance="langgraph",
            task_id=candidate.get("task_id"), task_stage=candidate.get("task_stage"),
            runtime=candidate.get("runtime"), evidence=candidate.get("evidence"),
        )
        return {"review": receipt}

    return submit
