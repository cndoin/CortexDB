"""Optional integration suite. Run after npm run build:cli with the adapter dependencies installed."""
import asyncio
import json
from pathlib import Path
import subprocess
from typing import TypedDict
import unittest
from uuid import uuid4

from langchain_core.documents import Document
from langchain_mcp_adapters.client import MultiServerMCPClient
from langgraph.graph import START, END, StateGraph
from langgraph.checkpoint.memory import InMemorySaver

from cortexdb import Client
from cortexdb_langchain import CortexRetriever, retrieval_node, review_node
from test_client import ServerCase, REPO_ROOT


class State(TypedDict, total=False):
    query: str
    documents: list[Document]
    answerability: dict
    candidate: dict
    review: dict


class FrameworkChecks(ServerCase):
    def test_retriever(self):
        client = self.client()
        text = "Lapis orchid deployments require approval."
        fact = client.write(text, topic="release", session_id="orchid")
        retriever = CortexRetriever(client=client, topic="release", session_id="orchid")
        query = "Lapis orchid deployments"
        docs = retriever.invoke(query)
        self.assertEqual(docs[0].id, fact["id"])
        self.assertEqual(docs[0].page_content, text)
        self.assertIn("verdict", docs[0].metadata)
        self.assertEqual(asyncio.run(retriever.ainvoke(query))[0].id, fact["id"])
        private = CortexRetriever(client=Client(token="private-test-token"))
        self.assertNotIn("private-test-token", repr(private))
        self.assertNotIn("client", private.model_dump())
        self.assertEqual(retriever.model_copy(update={"topic":"absent"}).invoke(query), [])

    def test_graph(self):
        client = self.client()
        for thread, city in [("first", "Kyoto"), ("second", "Paris")]:
            client.write("Cobalt notebook location is " + city, topic="notes", session_id=thread)
        retriever = CortexRetriever(client=client, topic="notes")
        builder = StateGraph(State)
        builder.add_node("recall", retrieval_node(retriever))
        builder.add_edge(START, "recall")
        builder.add_edge("recall", END)
        checkpoints = InMemorySaver()
        graph = builder.compile(checkpointer=checkpoints)
        for thread, city in [("first", "Kyoto"), ("second", "Paris")]:
            config = {"configurable":{"thread_id":thread}}
            result = graph.invoke({"query":"Cobalt notebook location"},config)
            self.assertEqual([doc.page_content for doc in result["documents"]],["Cobalt notebook location is "+city])
            self.assertIn("verdict",result["answerability"])
        resumed = builder.compile(checkpointer=checkpoints)
        saved = resumed.get_state({"configurable":{"thread_id":"first"}})
        self.assertIn("Kyoto", saved.values["documents"][0].page_content)
        with self.assertRaisesRegex(ValueError,"thread_id"):
            builder.compile().invoke({"query":"Cobalt notebook"})
        self.assertIsNone(retriever.session_id)

    def test_review_replay(self):
        client = self.client()
        builder = StateGraph(State)
        builder.add_node("submit",review_node(client,topic="audit"))
        builder.add_edge(START,"submit")
        builder.add_edge("submit",END)
        graph = builder.compile()
        candidate = {"content":"The magenta lantern needs approval.", "request_id":str(uuid4()),
                     "task_id":str(uuid4()), "task_stage":"fix", "runtime":{"os":"linux"}}
        first = graph.invoke({"candidate":candidate})["review"]
        self.assertTrue(first["created"])
        self.assertEqual(first["state"],"pending")
        retry = asyncio.run(graph.ainvoke({"candidate":candidate}))["review"]
        self.assertEqual(first["id"],retry["id"])
        self.assertFalse(retry["created"])
        self.assertEqual(client.search("magenta lantern",topic="audit")["ranked"],[])
        self.assertEqual(client.review_candidate(first["id"],"reject")["state"],"rejected")

    def test_generated_mcp(self):
        config = json.loads(subprocess.check_output(["node","dist/cli.js","mcp-config","--target","langchain",
            "--db",str(Path(self.workdir)/"mcp.db")],cwd=REPO_ROOT))
        async def exercise():
            client = MultiServerMCPClient(config)
            tools = {tool.name: tool for tool in await client.get_tools()}
            text = "The amber archive uses golden binders."
            await tools["memory_write"].ainvoke({"content":text})
            result = await tools["memory_search"].ainvoke({"query":"amber archive golden binders"})
            self.assertIn(text, str(result))
        asyncio.run(exercise())


if __name__ == "__main__":
    unittest.main()
