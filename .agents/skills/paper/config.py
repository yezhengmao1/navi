"""用环境变量构造 PaperQA Settings 与缓存路径。"""

import os
from pathlib import Path


def load() -> dict:
    key = os.getenv("SILICONFLOW_API_KEY")
    if not key:
        raise SystemExit("缺少 SILICONFLOW_API_KEY。")
    cache = Path(os.getenv("PAPER_CACHE", "~/.navi/paper-cache")).expanduser()
    return {
        "cache": cache,
        "pdf_dir": cache / "pdfs",
        "index_dir": cache / "index",
        "manifest": cache / "manifest.json",
        "pqa_manifest": cache / "paperqa_manifest.csv",
        "api_key": key,
        "base_url": os.getenv("PAPER_BASE_URL", "https://api.siliconflow.cn/v1"),
        "llm": os.getenv("PAPER_LLM", "zai-org/GLM-5.2"),
        "embedding": os.getenv("PAPER_EMBEDDING", "Qwen/Qwen3-Embedding-8B"),
        # 每批嵌入的文本数。高维向量（如 Qwen3-Embedding-8B 4096 维）批量过大时
        # SiliconFlow 的响应体会被截断（~1MB）→ JSON 解析失败而整次建索引中断；
        # 故默认压到 4（每响应 ~260KB，远低于截断点），可用 PAPER_EMBEDDING_BATCH 调。
        "embedding_batch": int(os.getenv("PAPER_EMBEDDING_BATCH", 4)),
        "concurrency": int(os.getenv("PAPER_CONCURRENCY", 4)),
        "zotero": {k: os.environ["ZOTERO_" + k.upper()]
                   for k in ("api_key", "user_id", "group_id", "library_type",
                             "webdav_url", "webdav_user", "webdav_password")
                   if "ZOTERO_" + k.upper() in os.environ},
    }


def ensure_dirs(cfg: dict) -> None:
    cfg["pdf_dir"].mkdir(parents=True, exist_ok=True)
    cfg["index_dir"].mkdir(parents=True, exist_ok=True)


def paperqa_settings(cfg: dict):
    from paperqa import Settings

    base, key = cfg["base_url"], cfg["api_key"]
    os.environ["OPENAI_API_KEY"] = key
    os.environ["OPENAI_BASE_URL"] = base
    os.environ["OPENAI_API_BASE"] = base
    kw_llm = {"api_base": base, "api_key": key}
    kw_embed = {"api_base": base, "api_key": key, "encoding_format": "float"}
    llm = f"openai/{cfg['llm']}"
    return Settings(
        llm=llm,
        summary_llm=llm,
        llm_config={"kwargs": kw_llm},
        summary_llm_config={"kwargs": kw_llm},
        embedding=f"openai/{cfg['embedding']}",
        embedding_config={"batch_size": cfg["embedding_batch"], "kwargs": kw_embed},
        parsing={"multimodal": "off", "use_doc_details": False},
        agent={
            "agent_llm": llm,
            "agent_llm_config": {"kwargs": kw_llm},
            "agent_type": "fake",
            "index": {
                "name": "navi-paper",
                "paper_directory": str(cfg["pdf_dir"]),
                "index_directory": str(cfg["index_dir"]),
                "manifest_file": str(cfg["pqa_manifest"]),
                "sync_with_paper_directory": True,
                "recurse_subdirectories": False,
                "concurrency": cfg["concurrency"],
            },
        },
    )
