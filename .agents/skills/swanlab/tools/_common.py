"""
_common.py — SwanLab 工具的共享管线（非工具）。

只负责：读配置、注入凭证、构造 swanlab.Api、统一错误/输出纪律。
不含任何业务逻辑——每个真正的「工具」是 tools/ 下一个单一职责的脚本。

SDK 直接读取 SWANLAB_API_KEY、SWANLAB_API_HOST、SWANLAB_WEB_HOST。
"""
import contextlib
import io
import json
import os
import sys

def eprint(*a, **k):
    print(*a, file=sys.stderr, **k)


def emit(obj):
    """把裸数据以 JSON 写到 stdout。"""
    print(json.dumps(obj, ensure_ascii=False, default=str))


def die(msg, code=2):
    print(json.dumps({"error": msg}, ensure_ascii=False))
    sys.exit(code)


@contextlib.contextmanager
def quiet():
    """把 SwanLab 的 print/横幅吞进 stderr，保持 stdout 干净。"""
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        try:
            yield
        finally:
            txt = buf.getvalue()
            if txt.strip():
                eprint(txt.rstrip())


def _load_config():
    if not os.getenv("SWANLAB_API_KEY"):
        die("缺少 SWANLAB_API_KEY。")
    return {"username": os.getenv("SWANLAB_USERNAME"), "project": os.getenv("SWANLAB_PROJECT")}


def _get_api():
    with quiet():
        import swanlab

        return swanlab.Api()


@contextlib.contextmanager
def session():
    """统一入口：产出 (cfg, api)，并把所有异常收敛成单行 JSON 错误。"""
    try:
        cfg = _load_config()
        api = _get_api()  # swanlab.Api 构造即校验鉴权
        yield cfg, api
    except SystemExit:
        raise
    except Exception as e:  # noqa: BLE001
        die(f"{type(e).__name__}: {e}")


def add_path_args(ap):
    ap.add_argument("--path", help="username/project/run_id")
    ap.add_argument("--username")
    ap.add_argument("--project")
    ap.add_argument("--exp", help="run_id")


def resolve_path(api, cfg, args):
    """组装 'username/project/run_id'。优先 --path，否则用 --username/--project/--exp + 配置默认。"""
    if getattr(args, "path", None):
        return args.path
    username = getattr(args, "username", None) or cfg.get("username") or api.username
    project = getattr(args, "project", None) or cfg.get("project")
    exp = getattr(args, "exp", None)
    if not (username and project and exp):
        die("需要完整实验路径：用 --path username/project/run_id，或同时给出 --username/--project/--exp。")
    return f"{username}/{project}/{exp}"


def exp_brief(exp):
    """从 Experiment 对象抽取可 JSON 化的元信息，原样透传。"""
    out = {}
    for attr in ("name", "state", "run_id", "url", "description", "group",
                 "job_type", "created_at", "finished_at"):
        try:
            val = getattr(exp, attr)
        except Exception:
            continue
        if val is not None:
            out[attr] = val
    return out
