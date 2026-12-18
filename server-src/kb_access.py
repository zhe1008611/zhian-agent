"""Common visibility policy for Zhian course assets and automatic mirroring."""
import re

HIDDEN_SYNC = frozenset(("disabled", "dify_missing", "local_missing", "index_failed", "remote_empty", "conflict", "excluded"))
_PRIVATE = re.compile(r"题库|试题|试卷|答案|题解|教师专用|内部资料|阅卷|answer[\s_.-]*key|exam[\s_.-]*bank", re.I)
_VIDEO = re.compile(r"\.(?:mp4|mov|mkv|m4v|mpeg|avi|flv|webm|wmv)$", re.I)

def _label(asset):
    row = dict(asset)
    return ' '.join(str(row.get(k) or '') for k in ('chapter','title','filename')).strip()

def restricted(asset):
    return bool(_PRIVATE.search(_label(asset)))

def excluded(asset):
    row = dict(asset)
    return row.get("kind") in ("task", "video") or bool(_VIDEO.search(_label(asset)))

