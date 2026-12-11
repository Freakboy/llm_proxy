#!/usr/bin/env python3
import json
import copy
import time
import argparse
import httpx
import base64
import hashlib
import hmac
import secrets
from datetime import timedelta
from flask import Flask, request, Response, jsonify, render_template, redirect, session, url_for
import os
import threading
from urllib.parse import urlsplit, urlunsplit
from collections import deque
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from uuid import uuid4
from urllib.parse import urlparse, parse_qs

app = Flask(__name__, template_folder="static")
app.secret_key = secrets.token_hex(32)
app.config.update(
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
    PERMANENT_SESSION_LIFETIME=timedelta(days=30),
)
CONFIG = {}
CONFIG_PATH = "config.json"
CONFIG_MTIME_NS = None
CONFIG_FILE_STATE = None
CONFIG_FAILED_STATE = None
CONFIG_SYNC_ERROR = None
CONFIG_LOCK = threading.RLock()
CONFIG_WATCHER_STARTED = False
REQUEST_LOGS = deque(maxlen=2000)
REQUEST_LOG_LOCK = threading.RLock()
MODEL_REFRESH_JOBS = {}
MODEL_REFRESH_LOCK = threading.RLock()
UPSTREAM_FAILURES = {}
UPSTREAM_FAILURE_LOCK = threading.RLock()
AUTH_HEADER_NAMES = {"authorization", "x-api-key", "api-key", "x-goog-api-key"}
CHANNEL_TYPES = {"claude", "gemini", "openai-chat", "openai-oai", "openai-responses"}

# 配置读写
def load_config(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)

def config_file_state():
    stat = os.stat(CONFIG_PATH)
    return (stat.st_ino, stat.st_size, stat.st_mtime_ns)

def save_config():
    global CONFIG_MTIME_NS, CONFIG_FILE_STATE, CONFIG_FAILED_STATE, CONFIG_SYNC_ERROR
    with CONFIG_LOCK:
        directory = os.path.dirname(os.path.abspath(CONFIG_PATH))
        temp_path = os.path.join(directory, f".{os.path.basename(CONFIG_PATH)}.{os.getpid()}.tmp")
        mode = os.stat(CONFIG_PATH).st_mode & 0o777 if os.path.exists(CONFIG_PATH) else 0o600
        try:
            with open(temp_path, "w", encoding="utf-8") as config_file:
                json.dump(CONFIG, config_file, indent=4, ensure_ascii=False)
                config_file.flush()
                os.fsync(config_file.fileno())
            os.chmod(temp_path, mode)
            os.replace(temp_path, CONFIG_PATH)
        finally:
            if os.path.exists(temp_path):
                os.remove(temp_path)
        CONFIG_FILE_STATE = config_file_state()
        CONFIG_MTIME_NS = CONFIG_FILE_STATE[2]
        CONFIG_FAILED_STATE = None
        CONFIG_SYNC_ERROR = None

def sync_config_from_disk():
    global CONFIG_MTIME_NS, CONFIG_FILE_STATE, CONFIG_FAILED_STATE, CONFIG_SYNC_ERROR
    try:
        current_state = config_file_state()
    except FileNotFoundError:
        return False
    if current_state == CONFIG_FILE_STATE or current_state == CONFIG_FAILED_STATE:
        return False

    try:
        with CONFIG_LOCK:
            loaded = load_config(CONFIG_PATH)
            if not isinstance(loaded, dict) or not isinstance(loaded.get("channels"), list):
                raise ValueError("config must contain a channels list")
            CONFIG.clear()
            CONFIG.update(loaded)
            if CONFIG.get("adminSessionSecret"):
                app.secret_key = CONFIG["adminSessionSecret"]
            CONFIG_FILE_STATE = current_state
            CONFIG_MTIME_NS = current_state[2]
            CONFIG_FAILED_STATE = None
            CONFIG_SYNC_ERROR = None
        print(f"Reloaded config from {CONFIG_PATH}")
        return True
    except (OSError, ValueError) as error:
        CONFIG_FAILED_STATE = current_state
        CONFIG_SYNC_ERROR = str(error)
        print(f"Failed to reload config from {CONFIG_PATH}: {error}")
        return False

def config_watch_loop(stop_event=None):
    while not stop_event or not stop_event.is_set():
        sync_config_from_disk()
        if stop_event:
            stop_event.wait(1)
        else:
            time.sleep(1)

def start_config_watcher():
    global CONFIG_WATCHER_STARTED
    if CONFIG_WATCHER_STARTED:
        return
    CONFIG_WATCHER_STARTED = True
    threading.Thread(target=config_watch_loop, name="config-watcher", daemon=True).start()

@app.before_request
def sync_external_config_changes():
    sync_config_from_disk()

def hash_api_key(api_key):
    return hashlib.sha256(api_key.encode("utf-8")).hexdigest()

def configured_api_keys():
    return [
        entry
        for entry in CONFIG.get("apiKeys", [])
        if isinstance(entry, dict) and entry.get("enabled", True) and entry.get("keyHash")
    ]

def request_credential():
    authorization = request.headers.get("Authorization", "")
    if authorization.lower().startswith("bearer "):
        return authorization[7:].strip(), "authorization-bearer"
    if authorization and " " not in authorization.strip():
        return authorization.strip(), "authorization-raw"
    for header_name in ("x-api-key", "api-key", "x-goog-api-key"):
        value = request.headers.get(header_name)
        if value:
            return value.strip(), header_name
    for query_name in ("key", "api_key"):
        value = request.args.get(query_name)
        if value:
            return value.strip(), f"query-{query_name}"
    return "", "missing"

def request_api_key():
    return request_credential()[0]

def matching_api_key(api_key):
    if not api_key:
        return None
    candidate_hash = hash_api_key(api_key)
    for entry in configured_api_keys():
        if hmac.compare_digest(entry["keyHash"], candidate_hash):
            return entry
    return None

def admin_authenticated():
    session_hash = session.get("apiKeyHash")
    if session_hash and any(
        hmac.compare_digest(entry["keyHash"], session_hash)
        for entry in configured_api_keys()
    ):
        return True
    return matching_api_key(request_api_key()) is not None

@app.before_request
def require_configured_api_key():
    if not configured_api_keys():
        return None
    if request.path in {"/admin/login", "/admin/logout"}:
        return None
    if request.path.startswith("/admin"):
        if admin_authenticated():
            return None
        if request.path.startswith("/admin/api"):
            return jsonify({"error": "Unauthorized"}), 401, {"WWW-Authenticate": "Bearer"}
        return redirect(url_for("admin_login", next=request.full_path))
    if request.path.startswith("/v1/") or request.path.startswith("/providers/"):
        if matching_api_key(request_api_key()):
            return None
        presented_key, source = request_credential()
        prefix = presented_key[:8] if presented_key else "<none>"
        record_request_log(
            "<authentication>",
            "auth",
            None,
            None,
            401,
            time.monotonic(),
            f"authentication failed; source={source}; prefix={prefix}",
            response_bytes=0,
        )
        return jsonify({"error": "Invalid or missing API key"}), 401, {"WWW-Authenticate": "Bearer"}
    return None

def request_log_path():
    configured = CONFIG.get("requestLogPath")
    if configured:
        return configured
    config_dir = os.path.dirname(os.path.abspath(CONFIG_PATH))
    return os.path.join(config_dir, "request_logs.jsonl")

def load_request_logs():
    path = request_log_path()
    if not os.path.exists(path):
        return
    with REQUEST_LOG_LOCK:
        REQUEST_LOGS.clear()
        try:
            with open(path, "r", encoding="utf-8") as log_file:
                for line in log_file:
                    try:
                        REQUEST_LOGS.append(json.loads(line))
                    except (ValueError, json.JSONDecodeError):
                        continue
        except OSError as error:
            print(f"Failed to load request logs: {error}")

def record_request_log(request_model, req_type, channel, upstream_model, status, started_at, error=None, stream=False, response_bytes=None, route=None):
    entry = {
        "id": time.time_ns(),
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "requestType": req_type,
        "route": route or request.path,
        "requestModel": request_model,
        "channel": channel,
        "upstreamModel": upstream_model,
        "status": status,
        "durationMs": round((time.monotonic() - started_at) * 1000, 1),
        "stream": bool(stream),
        "responseBytes": response_bytes,
        "error": str(error) if error else None,
    }
    path = request_log_path()
    try:
        with REQUEST_LOG_LOCK:
            REQUEST_LOGS.append(entry)
            with open(path, "a", encoding="utf-8") as log_file:
                log_file.write(json.dumps(entry, ensure_ascii=False) + "\n")
            if os.path.getsize(path) > 5 * 1024 * 1024:
                temp_path = path + ".tmp"
                with open(temp_path, "w", encoding="utf-8") as log_file:
                    for item in REQUEST_LOGS:
                        log_file.write(json.dumps(item, ensure_ascii=False) + "\n")
                os.replace(temp_path, path)
    except OSError as log_error:
        print(f"Failed to write request log: {log_error}")
    return entry

def require_json_object():
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        raise ValueError("Request body must be a JSON object")
    return data

def normalize_string_list(value, field_name):
    if value is None:
        return []
    if not isinstance(value, list):
        raise ValueError(f"{field_name} must be a list")
    return [str(item).strip() for item in value if str(item).strip()]

def normalize_headers(value, field_name):
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ValueError(f"{field_name} must be an object")
    return {str(key).strip(): str(item) for key, item in value.items() if str(key).strip()}

def normalize_proxy(value, field_name="proxy"):
    proxy = str(value or "").strip()
    if not proxy:
        return ""
    parsed = urlsplit(proxy)
    if parsed.scheme.lower() not in {"http", "https", "socks5", "socks5h"} or not parsed.hostname:
        raise ValueError(f"{field_name} must be an http(s) or socks5 URL")
    return proxy

def effective_proxy(channel):
    if channel.get("proxyMode") == "direct":
        return None
    if channel.get("proxyMode") == "inherit":
        return CONFIG.get("proxy") or None
    return channel.get("proxy") or CONFIG.get("proxy") or None

def public_proxy(proxy):
    if not proxy:
        return {"configured": False, "display": ""}
    parsed = urlsplit(proxy)
    host = parsed.hostname or ""
    if parsed.port:
        host += f":{parsed.port}"
    return {"configured": True, "display": f"{parsed.scheme}://{host}"}

def normalize_model_map(value):
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ValueError("model_map must be an object")
    return {
        str(source).strip(): normalize_string_list(targets, f"model_map.{source}")
        for source, targets in value.items()
        if str(source).strip()
    }

MODEL_MODALITIES = {"text", "image", "audio", "video", "pdf"}

def normalize_model_metadata(value):
    if not isinstance(value, dict):
        raise ValueError("metadata must be an object")
    result = {}
    for field in ("context_length", "max_output_tokens"):
        if field not in value:
            continue
        number = value[field]
        if isinstance(number, bool) or not isinstance(number, int) or number < (1 if field == "context_length" else 0):
            raise ValueError(f"{field} must be a valid token count")
        result[field] = number
    for field in ("input_modalities", "output_modalities"):
        if field not in value:
            continue
        items = value[field]
        if not isinstance(items, list) or any(not isinstance(item, str) or item not in MODEL_MODALITIES for item in items):
            raise ValueError(f"{field} must be a list of supported modalities")
        result[field] = sorted(set(items))
    for field in ("reasoning", "tool_call"):
        if field in value:
            if not isinstance(value[field], bool):
                raise ValueError(f"{field} must be true or false")
            result[field] = value[field]
    return result

def upstream_model_metadata(record):
    """Keep known capability fields only, never arbitrary upstream attributes."""
    if not isinstance(record, dict):
        return {}
    limits = record.get("limit") if isinstance(record.get("limit"), dict) else {}
    architecture = record.get("architecture") if isinstance(record.get("architecture"), dict) else {}
    modalities = record.get("modalities") if isinstance(record.get("modalities"), dict) else {}
    provider = record.get("top_provider") if isinstance(record.get("top_provider"), dict) else {}
    capabilities = record.get("capabilities") if isinstance(record.get("capabilities"), dict) else {}
    candidates = {
        "context_length": [record.get("context_length"), record.get("context_window"), record.get("max_model_len"), limits.get("context"), provider.get("context_length"), record.get("inputTokenLimit")],
        "max_output_tokens": [record.get("max_output_tokens"), record.get("max_completion_tokens"), limits.get("output"), provider.get("max_completion_tokens"), record.get("outputTokenLimit")],
        "input_modalities": [record.get("input_modalities"), architecture.get("input_modalities"), modalities.get("input")],
        "output_modalities": [record.get("output_modalities"), architecture.get("output_modalities"), modalities.get("output")],
        "reasoning": [record.get("reasoning"), capabilities.get("reasoning")],
        "tool_call": [record.get("tool_call"), capabilities.get("tool_call")],
    }
    result = {}
    for field, values in candidates.items():
        for value in values:
            if value is None:
                continue
            try:
                result.update(normalize_model_metadata({field: value}))
                break
            except ValueError:
                continue
    parameters = record.get("supported_parameters")
    if isinstance(parameters, list):
        if "reasoning" not in result and any(item in parameters for item in ("reasoning", "reasoning_effort", "include_reasoning")):
            result["reasoning"] = True
        if "tool_call" not in result and "tools" in parameters:
            result["tool_call"] = True
    return result

def saved_model_metadata(container, field, model):
    records = container.get(field, {})
    if not isinstance(records, dict):
        return {}
    return upstream_model_metadata(records.get(model, {}))

def alias_metadata(container, model):
    """Alias overrides never participate in concrete upstream metadata."""
    if model in container.get("mapping_metadata_overrides", {}):
        return saved_model_metadata(container, "mapping_metadata_overrides", model)
    # Read legacy alias-only settings without rewriting production configuration.
    channels = CONFIG.get("channels", []) if container is CONFIG else [container]
    if any(model in merge_models(item.get("model", []), item.get("models", [])) for item in channels):
        return {}
    return saved_model_metadata(container, "model_metadata_overrides", model)

def alias_parameter_mode(container, model):
    return container.get("mapping_metadata_modes", {}).get(model, "inherit")

def effective_alias_metadata(channel, model, inherited):
    """Alias snapshots are independent of routes; channel settings remain strongest."""
    metadata = {} if alias_parameter_mode(CONFIG, model) == "snapshot" else dict(inherited)
    metadata.update(alias_metadata(CONFIG, model))
    if alias_parameter_mode(channel, model) == "snapshot":
        metadata = {}
    metadata.update(alias_metadata(channel, model))
    return metadata

def effective_model_metadata(channel, model):
    return {
        **saved_model_metadata(channel, "model_metadata", model),
        **saved_model_metadata(CONFIG, "model_metadata_overrides", model),
        **saved_model_metadata(channel, "model_metadata_overrides", model),
    }

def source_metadata_provenance(channel, model):
    sources = {field: "upstream" for field in saved_model_metadata(channel, "model_metadata", model)}
    sources.update(channel.get("model_metadata_sources", {}).get(model, {}))
    sources.update({field: "manual" for field in saved_model_metadata(CONFIG, "model_metadata_overrides", model)})
    sources.update({field: channel.get("model_metadata_override_sources", {}).get(model, {}).get(field, "manual") for field in saved_model_metadata(channel, "model_metadata_overrides", model)})
    return sources

def model_inventory(index=None):
    """Index configured sources once; aliases may also have a concrete source role."""
    channels = CONFIG.get("channels", [])
    selected = [(index, channels[index])] if index is not None else list(enumerate(channels))
    records = {}
    global_aliases = set(parse_model_mappings(CONFIG))
    aliases = global_aliases | {alias for _, channel in selected for alias in parse_model_mappings(channel)}
    for position, channel in selected:
        manual, discovered = set(merge_models(channel.get("model", []))), set(merge_models(channel.get("models", [])))
        missing = set(channel.get("missing_upstream_models", []))
        for model in manual | discovered:
            record = records.setdefault(model, {"id": model, "kind": "model", "is_alias": model in aliases, "origins": [], "upstreams": []})
            record["origins"].append({"channel": position, "name": channel.get("name", ""), "type": channel.get("type", ""), "manual": model in manual, "discovered": model in discovered, "enabled": channel.get("weight", 0) >= 0, "missing": model in missing, "metadata": effective_model_metadata(channel, model), "metadata_sources": source_metadata_provenance(channel, model)})
            if index is not None or channel.get("weight", 0) >= 0:
                record["upstreams"].append({"channel": channel.get("name", ""), "model": model, "metadata": effective_model_metadata(channel, model)})
            if index is not None:
                record["override"] = saved_model_metadata(channel, "model_metadata_overrides", model)
                record["inherited_metadata"] = {**saved_model_metadata(channel, "model_metadata", model), **saved_model_metadata(CONFIG, "model_metadata_overrides", model)}
                record["metadata_sources"] = source_metadata_provenance(channel, model)
                record["inherited_metadata_sources"] = source_metadata_provenance({**channel, "model_metadata_overrides": {}}, model)
    for model, record in records.items():
        record["metadata"] = intersect_model_metadata([source["metadata"] for source in record["upstreams"]])
        record.setdefault("override", saved_model_metadata(CONFIG, "model_metadata_overrides", model))
        record["removable"] = index is not None
    channel = channels[index] if index is not None else None
    for model in set(model_metadata_ids(channel)) - records.keys():
        records[model] = {**model_metadata_record(model, channel), "kind": "alias" if model in aliases else "parameters", "is_alias": model in aliases, "origins": [], "removable": False}
    return [records[model] for model in sorted(records)]

def intersect_model_metadata(records):
    if not records:
        return {}
    result = {}
    for field in ("context_length", "max_output_tokens", "input_modalities", "output_modalities", "reasoning", "tool_call"):
        # Unknown on any failover target remains unknown on the alias.
        if any(field not in record for record in records):
            continue
        values = [record[field] for record in records]
        if field in ("context_length", "max_output_tokens"):
            result[field] = min(values)
        elif field.endswith("modalities"):
            result[field] = sorted(set(values[0]).intersection(*map(set, values[1:])))
        else:
            result[field] = all(values)
    return result

def model_metadata_record(model, channel=None, include_inherited=True, concrete=False):
    upstreams = []
    channels = [channel] if channel is not None else sorted(CONFIG.get("channels", []), key=lambda item: item.get("weight", 0), reverse=True)
    mapping_key = not concrete and model in parse_model_mappings(CONFIG)
    for item in channels:
        if channel is None and item.get("weight", 0) < 0:
            continue
        available = merge_models(item.get("model", []), item.get("models", []))
        mapped = not concrete and (mapping_key or model in parse_model_mappings(item))
        targets = match_model_mappings(model, item) if mapped else ([model] if concrete and model in available else match_models_in_channel(model, available))
        if channel is not None and not targets and not mapped:
            targets = [model]  # Allow parameters for hidden upstream targets.
        sources = [
            {"channel": item["name"], "model": target, "metadata": effective_model_metadata(item, target)}
            for target in targets
        ]
        if mapped:
            for source in sources:
                source["metadata"] = effective_alias_metadata(item, model, source["metadata"])
        upstreams.extend(sources)
    is_alias = not concrete and (mapping_key or any(model in parse_model_mappings(item) for item in channels))
    container = channel if channel is not None else CONFIG
    override = alias_metadata(container, model) if is_alias else saved_model_metadata(container, "model_metadata_overrides", model)
    metadata = intersect_model_metadata([source["metadata"] for source in upstreams])
    # Defaults have already been applied per source, before channel overrides.
    # Reapplying them after aggregation would invert precedence in the global view.
    if not upstreams:
        metadata = effective_alias_metadata(channel or {}, model, {}) if is_alias else {
            **saved_model_metadata(CONFIG, "model_metadata_overrides", model), **override}
    record = {"id": model, "metadata": metadata, "override": override, "upstreams": upstreams,
              "parameter_mode": alias_parameter_mode(container, model) if is_alias else "inherit"}
    if channel is not None and include_inherited:
        field = "mapping_metadata_overrides" if is_alias else "model_metadata_overrides"
        inherited_channel = {**channel, field: {key: value for key, value in channel.get(field, {}).items() if key != model}}
        if is_alias:
            inherited_channel["model_metadata_overrides"] = {key: value for key, value in channel.get("model_metadata_overrides", {}).items() if key != model}
            inherited_channel["mapping_metadata_modes"] = {key: value for key, value in channel.get("mapping_metadata_modes", {}).items() if key != model}
        record["inherited_metadata"] = model_metadata_record(model, inherited_channel, False, concrete)["metadata"]
    return record

def model_metadata_ids(channel=None):
    models = set(parse_model_mappings(CONFIG))
    for item in ([channel] if channel is not None else CONFIG.get("channels", [])):
        if channel is None and item.get("weight", 0) < 0:
            continue
        models.update(merge_models(item.get("model", []), item.get("models", [])))
        models.update(parse_model_mappings(item))
        for field in ("model_metadata", "model_metadata_overrides"):
            if isinstance(item.get(field), dict):
                models.update(item[field])
        for targets in parse_model_mappings(item).values():
            models.update(targets)
    if channel is None and isinstance(CONFIG.get("model_metadata_overrides"), dict):
        models.update(CONFIG["model_metadata_overrides"])
    return sorted(model for model in models if isinstance(model, str) and model)

def save_config_update(updated):
    """Publish staged config only when the atomic disk write succeeds."""
    with CONFIG_LOCK:
        previous = dict(CONFIG)
        CONFIG.clear()
        CONFIG.update(updated)
        try:
            save_config()
        except OSError:
            CONFIG.clear()
            CONFIG.update(previous)
            raise

def configuration_revision(container=None):
    value = CONFIG if container is None else container
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=True).encode()).hexdigest()

def check_revision(data, container=None):
    if data.get("expected_revision") is not None and data["expected_revision"] != configuration_revision(container):
        raise ModelPreviewConflict("配置已变化，请重新读取并确认草稿后再保存")

def model_references(index, models, channel=None):
    channel = channel if channel is not None else CONFIG["channels"][index]
    local = parse_model_mappings(channel)
    references = []
    for alias, targets in local.items():
        for model in models:
            if model in targets:
                references.append({"model": model, "alias": alias, "channel": index, "scope": "channel"})
    for alias, targets in parse_model_mappings(CONFIG).items():
        if alias in local:
            continue
        for model in models:
            if any(mapped_model_matches(target, model) for target in targets):
                references.append({"model": model, "alias": alias, "channel": None, "scope": "global"})
    return references

def staged_mapping_imports(data, mappings, channel_index=None):
    imports = data.get("model_imports", [])
    if not isinstance(imports, list) or len(imports) > 100:
        raise ValueError("model_imports must be a list of at most 100 previews")
    channels = list(CONFIG.get("channels", []))
    targets = {model for values in mappings.values() for model in values}
    for selection in imports:
        if not isinstance(selection, dict):
            raise ValueError("Invalid model import")
        index = selection.get("channel")
        if isinstance(index, bool) or not isinstance(index, int) or index < 0 or index >= len(channels):
            raise ValueError("Import source channel is invalid")
        if channel_index is not None and index != channel_index:
            raise ValueError("Channel mappings can import only from their own channel")
        if selection.get("mode", "merge") != "merge":
            raise ValueError("Mapping imports must merge existing models")
        selected = selection.get("models")
        if not isinstance(selected, list) or any(not isinstance(model, str) or model not in targets for model in selected):
            raise ValueError("Imported models must be referenced by the mapping")
        channels[index] = apply_model_import(channels[index], selection, CONFIG["channels"][index], index)
    return channels

def mapping_parameter_updates(container, data, mappings, retained_aliases=()):
    """Apply only explicitly staged alias parameters in the mapping transaction."""
    updates = data.get("mapping_parameters", {})
    if not isinstance(updates, dict):
        raise ValueError("mapping_parameters must be an object")
    retained = set(mappings) | set(retained_aliases)
    overrides = {alias: metadata for alias, metadata in container.get("mapping_metadata_overrides", {}).items() if alias in retained}
    for alias, metadata in updates.items():
        if alias not in mappings:
            raise ValueError("Parameters must belong to a selected mapping alias")
        normalized = normalize_model_metadata(metadata)
        overrides[alias] = normalized
    modes = data.get("mapping_parameter_modes", {})
    if not isinstance(modes, dict) or any(alias not in mappings or mode not in ("inherit", "snapshot") for alias, mode in modes.items()):
        raise ValueError("Invalid mapping parameter modes")
    saved_modes = {alias: mode for alias, mode in container.get("mapping_metadata_modes", {}).items() if alias in retained}
    for alias, mode in modes.items():
        if mode == "snapshot":
            if alias not in updates:
                raise ValueError("A parameter snapshot requires its complete metadata")
            saved_modes[alias] = mode
        else:
            saved_modes.pop(alias, None)
    result = {**container, "mapping_metadata_overrides": overrides}
    if saved_modes or "mapping_metadata_modes" in container:
        result["mapping_metadata_modes"] = saved_modes
    return result

def normalize_channel(data, existing=None, channel_index=None):
    channel = dict(existing or {})
    name = str(data.get("name", channel.get("name", ""))).strip()
    channel_type = str(data.get("type", channel.get("type", ""))).strip()
    base_url = str(data.get("baseUrl", channel.get("baseUrl", ""))).strip().rstrip("/")
    if not name:
        raise ValueError("Channel name is required")
    if channel_type not in CHANNEL_TYPES:
        raise ValueError("Unsupported channel type")
    if not base_url.startswith(("http://", "https://")):
        raise ValueError("baseUrl must start with http:// or https://")

    api_key = str(data.get("apiKey", "")).strip()
    proxy = normalize_proxy(data.get("proxy", channel.get("proxy", "")), "proxy")
    proxy_mode = data.get("proxyMode", channel.get("proxyMode"))
    if "proxyMode" not in data and "proxy" in data:
        proxy_mode = "custom" if proxy else "inherit"
    if "proxyMode" in data or proxy_mode is not None:
        if proxy_mode not in ("direct", "inherit", "custom"):
            raise ValueError("proxyMode must be direct, inherit or custom")
        if proxy_mode in ("direct", "inherit"):
            proxy = ""
        elif not proxy:
            raise ValueError("Custom proxy URL is required")
        channel["proxyMode"] = proxy_mode
    channel.update(
        {
            "name": name,
            "type": channel_type,
            "baseUrl": base_url,
            "proxy": proxy,
            "website": str(data.get("website", channel.get("website", ""))).strip(),
            "remark": str(data.get("remark", channel.get("remark", ""))).strip(),
            "weight": int(data.get("weight", channel.get("weight", 0))),
            "default": bool(data.get("default", channel.get("default", False))),
            "interval": max(0, int(data.get("interval", channel.get("interval", 0)))),
            "timeout": max(1, int(data.get("timeout", channel.get("timeout", 20)))),
            "model": normalize_string_list(data.get("model", channel.get("model", [])), "model"),
            "models": normalize_string_list(data.get("models", channel.get("models", [])), "models"),
            "model_map": normalize_model_map(data.get("model_map", parse_model_mappings(channel))),
            "add_headers": normalize_headers(data.get("add_headers", channel.get("add_headers", {})), "add_headers"),
            "modify_headers": normalize_headers(data.get("modify_headers", channel.get("modify_headers", {})), "modify_headers"),
            "remove_headers": normalize_string_list(data.get("remove_headers", channel.get("remove_headers", [])), "remove_headers"),
        }
    )
    if api_key:
        channel["apiKey"] = api_key
    elif "apiKey" not in channel:
        channel["apiKey"] = ""

    for legacy_key in ("modelMap", "model_mappings", "modelMappings"):
        channel.pop(legacy_key, None)
    if "model_import" in data:
        channel = apply_model_import(channel, data["model_import"], existing, channel_index)
    if "model_imports" in data:
        imports = data["model_imports"]
        if not isinstance(imports, list) or len(imports) > 100:
            raise ValueError("model_imports must be a list of at most 100 previews")
        for selection in imports:
            channel = apply_model_import(channel, selection, existing, channel_index)
    if "model_metadata_overrides" in data:
        overrides = data["model_metadata_overrides"]
        if not isinstance(overrides, dict):
            raise ValueError("model_metadata_overrides must be an object")
        channel["model_metadata_overrides"] = {}
        for model, metadata in overrides.items():
            if not isinstance(model, str) or not model.strip() or len(model) > 512:
                raise ValueError("Invalid metadata model ID")
            normalized = normalize_model_metadata(metadata)
            if normalized:
                channel["model_metadata_overrides"][model.strip()] = normalized
    if "model_metadata_override_sources" in data:
        sources = data["model_metadata_override_sources"]
        if not isinstance(sources, dict):
            raise ValueError("model_metadata_override_sources must be an object")
        if any(not isinstance(values, dict) for values in sources.values()):
            raise ValueError("Invalid parameter sources")
        channel["model_metadata_override_sources"] = {model: {field: source for field, source in values.items() if field in channel.get("model_metadata_overrides", {}).get(model, {}) and source in ("manual", "models.dev")} for model, values in sources.items()}
    if existing is not None:
        channel = clean_removed_models(channel, existing)
    return channel

# 核心匹配逻辑：跳过负权重渠道，weight 为 0 也参与匹配
def match_models_in_channel(request_model, channel_models):
    exact, contain, reverse_contain = [], [], []
    for m in channel_models:
        if m == request_model:
            exact.append(m)
        elif request_model in m:
            contain.append(m)
        elif m in request_model:
            reverse_contain.append(m)
    match_models = exact + contain + reverse_contain
    return match_models

def rank_matched_models(request_model, models):
    ordered = []
    seen = set()
    for model in models:
        if model not in seen:
            ordered.append(model)
            seen.add(model)

    if request_model in seen:
        seen.remove(request_model)
        remainder = [model for model in ordered if model in seen]
        remainder.sort(reverse=True)
        return [request_model] + remainder
    else:
        ordered_dedup = [model for model in ordered if model in seen]
        ordered_dedup.sort(reverse=True)
        return ordered_dedup

def merge_models(*model_groups):
    merged = []
    seen = set()
    for models in model_groups:
        raw_models = models if isinstance(models, list) else ([models] if models else [])
        for model in raw_models:
            if model and model not in seen:
                merged.append(model)
                seen.add(model)
    return merged

def parse_model_mappings(config):
    raw_mapping = (
        config.get("model_map")
        or config.get("modelMap")
        or config.get("model_mappings")
        or config.get("modelMappings")
    )
    mappings = {}

    if isinstance(raw_mapping, dict):
        for source_model, target_models in raw_mapping.items():
            if source_model:
                mappings[source_model] = merge_models(target_models)
        return mappings

    if isinstance(raw_mapping, list):
        for item in raw_mapping:
            if not isinstance(item, dict):
                continue
            source_model = (
                item.get("from")
                or item.get("source")
                or item.get("request")
                or item.get("model")
            )
            target_models = (
                item.get("to")
                or item.get("target")
                or item.get("targets")
                or item.get("models")
            )
            if source_model:
                mappings[source_model] = merge_models(target_models)
    return mappings

def mapped_model_matches(target_model, available_model, family_matching=None):
    if family_matching is None:
        family_matching = CONFIG.get("mapping_family_matching", False)
    if family_matching is not True:
        return target_model == available_model
    candidate = available_model.rsplit("/", 1)[-1] if "/" not in target_model else available_model
    return candidate == target_model or candidate.startswith(f"{target_model}-")

def match_mapped_models(mapped_models, available_models):
    matched = []
    seen = set()
    for target_model in mapped_models:
        for available_model in available_models:
            if mapped_model_matches(target_model, available_model) and available_model not in seen:
                matched.append(available_model)
                seen.add(available_model)
    return matched

def global_selection_aliases():
    return set(CONFIG.get("mapping_selection_aliases", [])) | {alias for item in CONFIG.get("channels", []) for alias in item.get("global_mapping_selections", {})}

def match_model_mappings(request_model, channel):
    channel_mappings = parse_model_mappings(channel)
    available_models = merge_models(channel.get("model", []), channel.get("models", []))
    if request_model in channel_mappings:
        targets = [model for model in channel_mappings[request_model] if model not in channel.get("removed_model_ids", [])]
        selections = channel.get("mapping_selections", {})
        global_selections = channel.get("global_mapping_selections", {})
        if request_model in parse_model_mappings(CONFIG) and request_model in global_selection_aliases():
            targets = [model for model in targets if model in global_selections.get(request_model, [])]
    else:
        mapped_models = parse_model_mappings(CONFIG).get(request_model, [])
        targets = match_mapped_models(mapped_models, available_models)
        selections = channel.get("global_mapping_selections", {})
        if request_model in global_selection_aliases() and request_model not in selections:
            return []
    if request_model in selections:
        targets = [model for model in targets if model in selections[request_model]]
    return targets

def clean_removed_models(channel, previous):
    """Preserve aliases, but never route deleted explicit local targets invisibly."""
    available = set(merge_models(channel.get("model", []), channel.get("models", [])))
    removed = set(merge_models(previous.get("model", []), previous.get("models", []))) - available
    channel = copy.deepcopy(channel)
    tombstones = sorted((set(previous.get("removed_model_ids", [])) | removed) - available)
    if tombstones or "removed_model_ids" in previous:
        channel["removed_model_ids"] = tombstones
    for field in ("model_metadata", "model_metadata_overrides", "model_metadata_sources", "model_metadata_override_sources"):
        if field in channel:
            channel[field] = {model: value for model, value in channel[field].items() if model not in removed}
    if "missing_upstream_models" in channel:
        channel["missing_upstream_models"] = [model for model in channel["missing_upstream_models"] if model not in removed]
    for field in ("mapping_selections", "global_mapping_selections"):
        if field in channel:
            channel[field] = {alias: [model for model in models if model not in removed] for alias, models in channel[field].items() if field != "mapping_selections" or parse_model_mappings(channel).get(alias) == parse_model_mappings(previous).get(alias)}
    return channel

def apply_mapping_selections(channels, data, mappings, index=None, family_matching=None):
    channels = copy.deepcopy(channels)
    field = "global_mapping_selections" if index is None else "mapping_selections"
    positions = range(len(channels)) if index is None else [index]
    supplied = data.get("mapping_selections", {})
    if not isinstance(supplied, dict) or any(alias not in mappings for alias in supplied):
        raise ValueError("Invalid mapping selections")
    if not channels and any(rows for rows in supplied.values()):
        raise ValueError("No channels available for mapping selections")
    for position in positions:
        channel = channels[position]
        previous_mappings = parse_model_mappings(CONFIG if index is None else CONFIG["channels"][index])
        selections = {alias: models for alias, models in channel.get(field, {}).items() if alias in mappings and previous_mappings.get(alias) == mappings[alias]}
        for alias, rows in supplied.items():
            if rows is None:
                selections.pop(alias, None)
                continue
            if not isinstance(rows, list):
                raise ValueError("Mapping selections must be a list")
            for row in rows:
                if not isinstance(row, dict) or type(row.get("channel")) is not int or row["channel"] not in positions or not isinstance(row.get("model"), str):
                    raise ValueError("Invalid selected channel/model")
                candidate = channels[row["channel"]]
                available = merge_models(candidate.get("model", []), candidate.get("models", []))
                explicit_hidden = index is not None and row["model"] in mappings[alias] and row["model"] not in candidate.get("removed_model_ids", [])
                if (row["model"] not in available and not explicit_hidden) or not any(mapped_model_matches(target, row["model"], family_matching) if index is None else target == row["model"] for target in mappings[alias]):
                    raise ValueError("Selected model does not match the current rule")
                local = parse_model_mappings(candidate)
                if index is None and alias in local and row["model"] not in local[alias]:
                    raise ValueError("Selected model is replaced by a channel mapping override")
            selections[alias] = list(dict.fromkeys(row["model"] for row in rows if row["channel"] == position))
        if selections or field in channel:
            channel[field] = selections
    return channels

def is_model_mapping_key(request_model, channel):
    return (
        request_model in parse_model_mappings(channel)
        or request_model in parse_model_mappings(CONFIG)
    )

def upstream_failure_key(request_model, channel_name, upstream_model):
    return (request_model, channel_name, upstream_model)

def mark_upstream_failure(request_model, channel_name, upstream_model, status):
    if status in (401, 402, 403, 410):
        cooldown = 300
    elif status == 429:
        cooldown = 30
    elif status >= 500:
        cooldown = 15
    else:
        cooldown = 5
    key = upstream_failure_key(request_model, channel_name, upstream_model)
    with UPSTREAM_FAILURE_LOCK:
        UPSTREAM_FAILURES[key] = {
            "status": status,
            "until": time.monotonic() + cooldown,
        }

def clear_upstream_failure(request_model, channel_name, upstream_model):
    key = upstream_failure_key(request_model, channel_name, upstream_model)
    with UPSTREAM_FAILURE_LOCK:
        UPSTREAM_FAILURES.pop(key, None)

def select_upstream_attempts(request_model, candidates):
    attempts = [
        (channel, upstream_model)
        for channel in candidates
        for upstream_model in channel["_matched_models"]
    ]
    now = time.monotonic()
    with UPSTREAM_FAILURE_LOCK:
        ready = [
            attempt
            for attempt in attempts
            if UPSTREAM_FAILURES.get(
                upstream_failure_key(request_model, attempt[0]["name"], attempt[1]),
                {"until": 0},
            )["until"] <= now
        ]
        if ready:
            return ready
        return []

def upstream_retry_after(request_model, candidates):
    now = time.monotonic()
    with UPSTREAM_FAILURE_LOCK:
        remaining = [
            UPSTREAM_FAILURES.get(
                upstream_failure_key(request_model, channel["name"], upstream_model),
                {"until": now},
            )["until"] - now
            for channel in candidates
            for upstream_model in channel["_matched_models"]
        ]
    return max(1, int(min((value for value in remaining if value > 0), default=1)))

def match_channels(request_model, req_type):
    candidates = []
    for ch in CONFIG["channels"]:
        # 只跳过负权重渠道；weight 为 0 的渠道仍参与匹配
        if ch.get("weight", 0) < 0:
            continue

        if ch["type"] != req_type:
            continue

        raw_model = ch.get("model", [])
        config_models = (
            raw_model
            if isinstance(raw_model, list)
            else ([raw_model] if raw_model else [])
        )

        if ch.get("default"):
            candidates.clear()
            mapped = match_model_mappings(request_model, ch)
            mapping_key = is_model_mapping_key(request_model, ch)
            model_list = (
                mapped
                if mapping_key
                else merge_models(
                    match_models_in_channel(request_model, config_models),
                    match_models_in_channel(request_model, ch.get("models", [])),
                )
            )
            ch_copy = dict(ch)
            ch_copy["_matched_models"] = model_list
            candidates.append(ch_copy)
            break

        mapped = match_model_mappings(request_model, ch)
        mapping_key = is_model_mapping_key(request_model, ch)
        matched = (
            mapped
            if mapping_key
            else merge_models(
                match_models_in_channel(request_model, config_models),
                match_models_in_channel(request_model, ch.get("models", [])),
            )
        )

        if matched:
            ch_copy = dict(ch)
            ch_copy["_matched_models"] = (
                matched if mapping_key else rank_matched_models(request_model, matched)
            )
            candidates.append(ch_copy)

    candidates.sort(key=lambda x: x.get("weight", 0), reverse=True)

    # 成功缓存逻辑保持不变...
    cached = SUCCESS_CACHE.get(request_model)
    if cached:
        target_ch_name = cached["channel_name"]
        target_model = cached["model"]
        for i, ch in enumerate(candidates):
            if ch["name"] == target_ch_name:
                # 将上次成功的具体模型移到该渠道模型列表的最前面
                match_ch = candidates.pop(i)
                if target_model in match_ch["_matched_models"]:
                    match_ch["_matched_models"].remove(target_model)
                    match_ch["_matched_models"].insert(0, target_model)
                candidates.insert(0, match_ch)
                print(
                    f"Using last cached channel: [{target_ch_name}] for [{request_model}] -> {target_model}"
                )
                break

    print(f"Final ranked candidates for [{request_model}]:")
    for idx, ch in enumerate(candidates, 1):
        print(f"  {idx}. {ch['name']} -> {ch['_matched_models']}")
    return candidates

# 管理台 API：只返回脱敏后的 key，保存时空 key 表示保留原值。
def public_channel(channel):
    result = dict(channel)
    result["model_map"] = parse_model_mappings(channel)
    aliases = set(result["model_map"]) | set(parse_model_mappings(CONFIG))
    result["mapping_metadata_overrides"] = {alias: alias_metadata(channel, alias) for alias in aliases}
    result["revision"] = configuration_revision(channel)
    result["apiKeyConfigured"] = bool(channel.get("apiKey"))
    result["apiKey"] = ""
    result.pop("add_headers", None)
    result.pop("modify_headers", None)
    result["proxy"] = ""
    result["proxyInfo"] = public_proxy(channel.get("proxy"))
    result["effectiveProxyInfo"] = public_proxy(effective_proxy(channel))
    return result

def public_configuration():
    """A revision and its public data captured together under CONFIG_LOCK."""
    return copy.deepcopy({
        "listen": CONFIG.get("listen", ""), "http2": bool(CONFIG.get("http2", False)),
        "configError": CONFIG_SYNC_ERROR, "configMtime": CONFIG_MTIME_NS, "configPath": CONFIG_PATH,
        "revision": configuration_revision(), "proxy": "", "proxyInfo": public_proxy(CONFIG.get("proxy")),
        "modelMap": parse_model_mappings(CONFIG), "mapping_selection_aliases": sorted(global_selection_aliases()),
        "mapping_family_matching": CONFIG.get("mapping_family_matching", False) is True,
        "mapping_metadata_overrides": {alias: alias_metadata(CONFIG, alias) for alias in parse_model_mappings(CONFIG)},
        "mapping_metadata_modes": CONFIG.get("mapping_metadata_modes", {}),
        "model_metadata_overrides": CONFIG.get("model_metadata_overrides", {}),
        "channels": [public_channel(channel) for channel in CONFIG.get("channels", [])],
    })

CONSOLE_ASSETS = frozenset({
    "admin-ui.css", "console-ui.css", "model-ui.css", "model-ui.js",
    "admin-page.css", "admin-page.js", "mappings-page.css", "mappings-page.js",
    "logs-page.css", "logs-page.js", "security-page.css", "security-page.js", "login-page.css",
})


@app.before_request
def restrict_console_static_files():
    # HTML shares this directory but must only be rendered by the admin routes.
    if request.endpoint == "static" and (request.view_args or {}).get("filename") not in CONSOLE_ASSETS:
        return Response(status=404)


def console_asset_version(filename):
    return str(os.stat(os.path.join(app.static_folder, filename)).st_mtime_ns)


@app.context_processor
def console_template_helpers():
    return {"console_asset": lambda filename: url_for("static", filename=filename, v=console_asset_version(filename))}


@app.after_request
def console_cache_policy(response):
    if request.path == "/admin" or request.path.startswith("/admin/"):
        # These documents now contain a fresh authenticated data snapshot.
        response.headers["Cache-Control"] = "private, no-store"
    elif request.endpoint == "static" and response.status_code == 200:
        filename = (request.view_args or {}).get("filename")
        if filename in CONSOLE_ASSETS and request.args.get("v") == console_asset_version(filename):
            response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    return response


@app.route("/admin", methods=["GET"])
def admin_page():
    with CONFIG_LOCK:
        initial = public_configuration()
    return render_template("admin.html", initial=initial)

@app.route("/admin/login", methods=["GET", "POST"])
def admin_login():
    if request.method == "GET":
        if not configured_api_keys() or admin_authenticated():
            return redirect(url_for("admin_page"))
        return render_template("login.html", error=None)

    data = request.get_json(silent=True) if request.is_json else request.form
    matched = matching_api_key(str((data or {}).get("apiKey", "")).strip())
    if not matched:
        if request.is_json:
            return jsonify({"error": "Invalid API key"}), 401
        return render_template("login.html", error="API Key 无效"), 401
    session.clear()
    session["apiKeyHash"] = matched["keyHash"]
    session.permanent = True
    target = request.args.get("next", "/admin")
    if not target.startswith("/") or target.startswith("//"):
        target = "/admin"
    if request.is_json:
        return jsonify({"status": "authenticated", "next": target})
    return redirect(target)

@app.route("/admin/logout", methods=["GET", "POST"])
def admin_logout():
    session.clear()
    return redirect(url_for("admin_login"))

@app.route("/admin/security", methods=["GET"])
def admin_security_page():
    with CONFIG_LOCK:
        initial = public_security_keys()
    return render_template("security.html", initial=initial)

@app.route("/admin/mappings", methods=["GET"])
def admin_mappings_page():
    with CONFIG_LOCK:
        initial = public_configuration()
    return render_template("mappings.html", initial=initial)

@app.route("/admin/models", methods=["GET"])
def admin_models_page():
    return redirect(url_for("admin_page"))

@app.route("/admin/api/models", methods=["GET", "POST", "DELETE"])
def admin_models_api():
    try:
        data = request.args if request.method == "GET" else require_json_object()
        index = data.get("channel")
        if index is not None:
            if isinstance(index, bool) or not isinstance(index, (int, str)):
                raise ValueError("channel must be an integer index")
            index = int(index)
        with CONFIG_LOCK:
            channels = CONFIG.get("channels", [])
            if index is not None and (index < 0 or index >= len(channels)):
                return jsonify({"error": "Channel not found"}), 404
            if request.method == "GET":
                return jsonify({"models": model_inventory(index), "revision": configuration_revision(CONFIG if index is None else channels[index]), "channels": [{"index": position, "name": item.get("name", ""), "type": item.get("type", "")} for position, item in enumerate(channels)]})
            check_revision(data, CONFIG if index is None else channels[index])
            if index is None and request.method == "DELETE":
                models = data.get("models")
                if not isinstance(models, list) or not models or any(not isinstance(model, str) or not model for model in models):
                    raise ValueError("Choose at least one model to remove")
                models = set(models)
                aliases = set(parse_model_mappings(CONFIG)) | set().union(*(set(parse_model_mappings(item)) for item in channels))
                updated_channels = copy.deepcopy(channels)
                for item in updated_channels:
                    previous = copy.deepcopy(item)
                    for field in ("model", "models"):
                        item[field] = [model for model in merge_models(item.get(field, [])) if model not in models]
                    for field in ("model_metadata", "model_metadata_overrides"):
                        item[field] = {model: value for model, value in item.get(field, {}).items() if model not in models}
                    item.update(clean_removed_models(item, previous))
                overrides = {model: value for model, value in CONFIG.get("model_metadata_overrides", {}).items() if model not in models or model in aliases}
                save_config_update({**CONFIG, "channels": updated_channels, "model_metadata_overrides": overrides})
                return jsonify({"status": "saved"})
            if index is None:
                raise ValueError("Choose a channel before adding or removing models")
            channel = dict(channels[index])
            if request.method == "POST":
                model = data.get("model")
                if not isinstance(model, str) or not model.strip() or len(model) > 512:
                    raise ValueError("model must be a nonempty model ID")
                model = model.strip()
                if model in merge_models(channel.get("model", []), channel.get("models", [])):
                    return jsonify({"error": "Model already exists; edit its parameters instead"}), 409
                if model in parse_model_mappings(CONFIG) or model in parse_model_mappings(channel):
                    return jsonify({"error": "Model ID is already used by a mapping alias"}), 409
                metadata = normalize_model_metadata(data.get("metadata", {}))
                channel["model"] = merge_models(channel.get("model", []), [model])
                if metadata:
                    channel["model_metadata_overrides"] = {**channel.get("model_metadata_overrides", {}), model: metadata}
            else:
                models = data.get("models")
                if not isinstance(models, list) or not models or any(not isinstance(model, str) or not model for model in models):
                    raise ValueError("Choose at least one model to remove")
                models = set(models)
                available = set(merge_models(channel.get("model", []), channel.get("models", [])))
                if not models.issubset(available):
                    raise ValueError("Only models configured in this channel can be removed")
                for field in ("model", "models"):
                    channel[field] = [model for model in merge_models(channel.get(field, [])) if model not in models]
                for field in ("model_metadata", "model_metadata_overrides"):
                    channel[field] = {model: value for model, value in channel.get(field, {}).items() if model not in models}
            updated_channels = list(channels)
            channel = clean_removed_models(channel, channels[index])
            updated_channels[index] = channel
            save_config_update({**CONFIG, "channels": updated_channels})
        return jsonify({"status": "saved", "channel": public_channel(channel)})
    except ModelPreviewConflict as error:
        return jsonify({"error": str(error)}), 409
    except OSError:
        return jsonify({"error": "Unable to save models; no runtime changes were applied"}), 500
    except (TypeError, ValueError) as error:
        return jsonify({"error": str(error)}), 400

@app.route("/admin/api/model-metadata", methods=["GET", "PUT"])
def admin_model_metadata():
    try:
        data = require_json_object() if request.method == "PUT" else request.args
        channel_index = data.get("channel")
        channel = None
        if channel_index is not None:
            if isinstance(channel_index, bool) or not isinstance(channel_index, (int, str)):
                raise ValueError("channel must be an index")
            index = int(channel_index)
        model = data.get("model")
        if model is not None and (not isinstance(model, str) or not model.strip() or len(model) > 512):
            raise ValueError("model must be a nonempty model ID")
        if model is not None:
            model = model.strip()
        with CONFIG_LOCK:
            if channel_index is not None:
                channels = CONFIG.get("channels", [])
                if index < 0 or index >= len(channels):
                    return jsonify({"error": "Channel not found"}), 404
                channel = channels[index]
            if request.method == "GET":
                ids = [model] if model else model_metadata_ids(channel)
                concrete = request.args.get("role") == "source"
                if concrete:
                    records = model_inventory(index if channel_index is not None else None)
                    return jsonify({"models": [item for item in records if item["kind"] == "model" and (model is None or item["id"] == model)], "revision": configuration_revision(channel)})
                return jsonify({"models": [model_metadata_record(item, channel, concrete=concrete) for item in ids], "revision": configuration_revision(channel)})
            if not model:
                raise ValueError("model is required")
            metadata = normalize_model_metadata(data.get("metadata"))
            container = channel if channel is not None else CONFIG
            check_revision(data, container)
            is_alias = model in parse_model_mappings(CONFIG) or model in parse_model_mappings(container) or (container is CONFIG and any(model in parse_model_mappings(item) for item in CONFIG.get("channels", [])))
            field = "mapping_metadata_overrides" if is_alias and data.get("role") != "source" else "model_metadata_overrides"
            overrides = dict(container.get(field, {}))
            if metadata or field == "mapping_metadata_overrides":
                overrides[model] = metadata
            else:
                overrides.pop(model, None)
            updated_container = {**container, field: overrides}
            if field == "mapping_metadata_overrides" and not metadata and "mapping_metadata_modes" in container:
                updated_container["mapping_metadata_modes"] = {alias: mode for alias, mode in container["mapping_metadata_modes"].items() if alias != model}
            if channel is None:
                save_config_update(updated_container)
            else:
                channels = list(CONFIG["channels"])
                channels[index] = updated_container
                save_config_update({**CONFIG, "channels": channels})
        return jsonify({"status": "saved"})
    except ModelPreviewConflict as error:
        return jsonify({"error": str(error)}), 409
    except OSError:
        return jsonify({"error": "Unable to save parameters; no runtime changes were applied"}), 500
    except (TypeError, ValueError) as error:
        return jsonify({"error": str(error)}), 400

MODEL_CATALOG_CACHE = {"until": 0, "data": {}}
MODEL_CATALOG_LOCK = threading.Lock()
MODEL_CATALOG_INDEX = (None, None)

def load_model_catalog():
    # A fixed public URL; never forward channel credentials or client headers.
    with MODEL_CATALOG_LOCK:
        if time.monotonic() >= MODEL_CATALOG_CACHE["until"]:
            response = httpx.get("https://models.dev/api.json", timeout=20, proxy=effective_proxy({}))
            response.raise_for_status()
            catalog = response.json()
            if not isinstance(catalog, dict):
                raise ValueError("Invalid model catalog")
            MODEL_CATALOG_CACHE.update(data=catalog, until=time.monotonic() + 3600)
        return MODEL_CATALOG_CACHE["data"]

def model_catalog_index(catalog):
    global MODEL_CATALOG_INDEX
    cached_data, cached_index = MODEL_CATALOG_INDEX
    if cached_data is catalog:
        return cached_index
    exact, normalized = {}, {}
    for provider, details in catalog.items():
        if not isinstance(details, dict) or not isinstance(details.get("models"), dict):
            continue
        for identifier, record in details["models"].items():
            if not isinstance(identifier, str) or not isinstance(record, dict):
                continue
            item = (provider, identifier, record)
            for key in {identifier, f"{provider}/{identifier}"}:
                exact.setdefault(key, []).append(item)
            key = identifier.rsplit("/", 1)[-1].replace("@", "-").casefold()
            normalized.setdefault(key, []).append(item)
    index = (exact, normalized)
    MODEL_CATALOG_INDEX = (catalog, index)
    return index

def catalog_model_candidates(model, catalog, index=None):
    # Lookup normalization is deliberately separate from the upstream request ID.
    # Keep version/date/parameter-size suffixes, including :20b versus :120b.
    key = model.rsplit("/", 1)[-1].replace("@", "-").casefold()
    exact, normalized = index if index is not None else model_catalog_index(catalog)
    candidates = []
    for provider, identifier, record in exact.get(model, []) or normalized.get(key, []):
        metadata = upstream_model_metadata(record)
        if metadata:
            candidates.append({"provider": provider, "id": identifier, "metadata": metadata})
    return candidates

def catalog_metadata_for_channel(model, channel, catalog, index=None):
    candidates = catalog_model_candidates(model, catalog, index)
    if not candidates:
        return {}, []
    def endpoint(value):
        if not isinstance(value, str):
            return None
        try:
            parts = urlsplit(value)
            if parts.scheme not in ("http", "https") or not parts.hostname:
                return None
        except ValueError:
            return None
        return (parts.scheme.casefold(), parts.netloc.casefold(), parts.path.rstrip("/").removesuffix("/v1").removesuffix("/v1beta"))
    source_endpoint = endpoint(channel.get("baseUrl"))
    same_endpoint = [item for item in candidates if source_endpoint is not None and endpoint(catalog[item["provider"]].get("api")) == source_endpoint]
    namespaced = [item for item in candidates if model == f"{item['provider']}/{item['id']}"]
    canonicals = {
        catalog[item["provider"]]["models"][item["id"]].get("canonical_model_id")
        for item in candidates
        if isinstance(catalog[item["provider"]]["models"][item["id"]].get("canonical_model_id"), str)
    }
    originals = [item for item in candidates if f"{item['provider']}/{item['id']}" in canonicals]
    preferred = same_endpoint or namespaced or originals or candidates
    # Conflicting equally plausible matches must not inflate advertised capability.
    return intersect_model_metadata([item["metadata"] for item in preferred]), preferred

@app.route("/admin/api/model-catalog", methods=["POST"])
def admin_model_catalog():
    try:
        data = require_json_object()
        model = data.get("model")
        if not isinstance(model, str) or not model.strip() or len(model) > 512:
            raise ValueError("model is required")
        model = model.strip()
        channel = None
        index = data.get("channel")
        if index is not None:
            if isinstance(index, bool) or not isinstance(index, int):
                raise ValueError("channel must be an integer index")
            if index < 0 or index >= len(CONFIG.get("channels", [])):
                return jsonify({"error": "Channel not found"}), 404
            channel = CONFIG["channels"][index]
            check_revision(data, channel)
        if channel is not None:
            channel = dict(channel)
        else:
            channel = {}
        for field in ("baseUrl", "type"):
            if field in data:
                channel[field] = data[field]
        alias = data.get("role") != "source" and (model in parse_model_mappings(CONFIG) or model in parse_model_mappings(channel))
        if index is None and data.get("role") != "source":
            alias = alias or any(model in parse_model_mappings(item) for item in CONFIG.get("channels", []))
        targets = list(dict.fromkeys(source["model"] for source in model_metadata_record(model, channel if index is not None else None)["upstreams"])) if alias else [model]
    except ModelPreviewConflict as error:
        return jsonify({"error": str(error)}), 409
    except (TypeError, ValueError) as error:
        return jsonify({"error": str(error)}), 400
    try:
        catalog = load_model_catalog()
        index = model_catalog_index(catalog)
        candidates, matched = [], True
        for target in targets:
            _, preferred = catalog_metadata_for_channel(target, channel, catalog, index)
            matched = matched and bool(preferred)
            for candidate in preferred:
                candidates.append({**candidate, "upstream_model": target} if alias else candidate)
        distinct = {json.dumps(item["metadata"], sort_keys=True) for item in candidates}
        conflict = len(distinct) > 1
        metadata = intersect_model_metadata([item["metadata"] for item in candidates]) if matched and not conflict else {}
        return jsonify({"source": "models.dev", "candidates": candidates, "metadata": metadata, "conflict": conflict, "matched": matched})
    except Exception:
        return jsonify({"error": "Unable to load models.dev catalog; no configuration was changed"}), 502

@app.route("/admin/api/mapping-catalog", methods=["POST"])
def admin_mapping_catalog():
    """Resolve draft targets with their provider context; never save alias values."""
    try:
        data = require_json_object()
        targets = data.get("targets")
        if not isinstance(targets, list) or not targets or len(targets) > 100 or any(not isinstance(target, str) or not target.strip() or len(target) > 512 for target in targets):
            raise ValueError("targets must contain 1 to 100 model IDs")
        targets = list(dict.fromkeys(target.strip() for target in targets))
        channel_index = data.get("channel")
        with CONFIG_LOCK:
            if channel_index is not None:
                if isinstance(channel_index, bool) or not isinstance(channel_index, int):
                    raise ValueError("channel must be an integer index")
                if channel_index < 0 or channel_index >= len(CONFIG.get("channels", [])):
                    raise ModelPreviewConflict("渠道已变化，请重新读取")
                container = CONFIG["channels"][channel_index]
            else:
                container = CONFIG
            check_revision(data, container)
            revision = configuration_revision(container)
            channels = copy.deepcopy([container] if channel_index is not None else [channel for channel in CONFIG.get("channels", []) if channel.get("weight", 0) >= 0])
        groups, unresolved = [], []
        catalog = load_model_catalog()
        catalog_index = model_catalog_index(catalog)
        for target in targets:
            found = False
            for channel in channels:
                concrete = [target] if channel_index is not None else match_mapped_models([target], merge_models(channel.get("model", []), channel.get("models", [])))
                for model in concrete:
                    found = True
                    metadata, candidates = catalog_metadata_for_channel(model, channel, catalog, catalog_index)
                    conflict = len({json.dumps(candidate["metadata"], sort_keys=True) for candidate in candidates}) > 1
                    groups.append({"key": str(len(groups)), "channel": channel.get("name", ""), "model": model,
                                   "candidates": candidates, "metadata": {} if conflict else metadata,
                                   "conflict": conflict, "matched": bool(candidates)})
            if not found:
                unresolved.append(target)
        with CONFIG_LOCK:
            if channel_index is not None and channel_index >= len(CONFIG.get("channels", [])):
                raise ModelPreviewConflict("渠道已变化，请重新读取")
            current = CONFIG if channel_index is None else CONFIG["channels"][channel_index]
            if configuration_revision(current) != revision:
                raise ModelPreviewConflict("配置已变化，请重新读取后获取参数")
        matched = bool(groups) and not unresolved and all(group["matched"] for group in groups)
        conflict = any(group["conflict"] for group in groups)
        metadata = intersect_model_metadata([group["metadata"] for group in groups]) if matched and not conflict else {}
        return jsonify(source="models.dev", groups=groups, unresolved=unresolved, matched=matched, conflict=conflict, metadata=metadata)
    except ModelPreviewConflict as error:
        return jsonify({"error": str(error)}), 409
    except (TypeError, ValueError) as error:
        return jsonify({"error": str(error)}), 400
    except Exception:
        return jsonify({"error": "Unable to load models.dev catalog; no configuration was changed"}), 502

MODEL_SETTINGS_PREVIEWS = {}

def model_settings_revision():
    # Bind confirmations to settings, not credentials. A digest is stored in previews.
    values = {"modelMap": parse_model_mappings(CONFIG), "mapping_family_matching": CONFIG.get("mapping_family_matching", False) is True, "overrides": CONFIG.get("model_metadata_overrides", {}), "mapping_overrides": CONFIG.get("mapping_metadata_overrides", {}), "mapping_modes": CONFIG.get("mapping_metadata_modes", {}), "channels": [
        {key: channel.get(key) for key in ("name", "type", "weight", "model", "models", "model_map", "model_metadata", "model_metadata_overrides", "mapping_metadata_overrides", "mapping_metadata_modes", "mapping_selections", "global_mapping_selections", "removed_model_ids")}
        for channel in CONFIG.get("channels", [])
    ]}
    return hashlib.sha256(json.dumps(values, sort_keys=True, ensure_ascii=True).encode()).hexdigest()

def save_named_model_settings(model, metadata):
    alias = model in parse_model_mappings(CONFIG) or any(model in parse_model_mappings(channel) for channel in CONFIG.get("channels", []))
    field = "mapping_metadata_overrides" if alias else "model_metadata_overrides"
    overrides = dict(CONFIG.get(field, {}))
    overrides[model] = {**(alias_metadata(CONFIG, model) if alias else saved_model_metadata(CONFIG, field, model)), **metadata}
    save_config_update({**CONFIG, field: overrides})

@app.route("/admin/api/models/auto-configure", methods=["POST"])
def admin_auto_configure_model():
    try:
        data = require_json_object()
        if "preview" in data:
            with CONFIG_LOCK:
                token = data["preview"]
                preview = MODEL_SETTINGS_PREVIEWS.get(token) if isinstance(token, str) else None
                if not preview or preview["until"] <= time.monotonic() or preview["revision"] != model_settings_revision():
                    return jsonify({"error": "模型设置已变化或预览已过期，请重新获取参数"}), 409
                if data.get("confirm") is not True:
                    raise ValueError("请明确确认后再应用参数")
                candidates = preview["candidates"]
                choice = data.get("candidate", 0 if len(candidates) == 1 else None)
                if isinstance(choice, bool) or not isinstance(choice, int) or choice < 0 or choice >= len(candidates):
                    raise ValueError("请选择一个模型参数候选")
                metadata = candidates[choice]["metadata"]
                save_named_model_settings(preview["model"], metadata)
                MODEL_SETTINGS_PREVIEWS.pop(token, None)
                return jsonify({"status": "saved", "model": preview["model"], "metadata": metadata})
        model = data.get("model")
        if not isinstance(model, str) or not model.strip() or len(model) > 512:
            raise ValueError("请提供有效的模型名称")
        model = model.strip()
        with CONFIG_LOCK:
            revision = model_settings_revision()
            record = model_metadata_record(model)
            alias = model in parse_model_mappings(CONFIG) or any(model in parse_model_mappings(channel) for channel in CONFIG.get("channels", []))
            targets = list(dict.fromkeys(source["model"] for source in record["upstreams"])) if alias else [model]
        try:
            catalog = load_model_catalog()
            index = model_catalog_index(catalog)
            candidates = []
            for target in targets:
                _, matches = catalog_metadata_for_channel(target, {}, catalog, index)
                for candidate in matches:
                    if candidate["metadata"] not in [item["metadata"] for item in candidates]:
                        candidates.append({**candidate, "upstream_model": target})
        except Exception:
            return jsonify({"error": "获取模型参数失败，请检查网络后重试；现有设置未改变"}), 502
        if not candidates:
            return jsonify({"error": "未找到这个模型的参数，请手动设置；现有设置未改变"}), 404
        with CONFIG_LOCK:
            if revision != model_settings_revision():
                return jsonify({"error": "模型设置已变化，请重新获取参数"}), 409
            proposed = candidates[0]["metadata"]
            conflicts = []
            containers = [("global", None, "全部同名模型", CONFIG)] + [("channel", position, channel.get("name", ""), channel) for position, channel in enumerate(CONFIG.get("channels", []))]
            for scope, position, name, container in containers:
                current = alias_metadata(container, model) if alias else saved_model_metadata(container, "model_metadata_overrides", model)
                fields = [field for field in current if any(field in candidate["metadata"] and current[field] != candidate["metadata"][field] for candidate in candidates)]
                if fields:
                    conflicts.append({"scope": scope, "channel": position, "name": name, "current": current, "proposed": proposed, "fields": fields})
            if len(candidates) == 1 and not conflicts:
                save_named_model_settings(model, proposed)
                return jsonify({"status": "saved", "model": model, "metadata": proposed})
            now = time.monotonic()
            for key in [key for key, value in MODEL_SETTINGS_PREVIEWS.items() if value["until"] <= now]:
                MODEL_SETTINGS_PREVIEWS.pop(key, None)
            if len(MODEL_SETTINGS_PREVIEWS) >= 100:
                MODEL_SETTINGS_PREVIEWS.pop(next(iter(MODEL_SETTINGS_PREVIEWS)))
            token = secrets.token_urlsafe(32)
            MODEL_SETTINGS_PREVIEWS[token] = {"model": model, "revision": revision, "candidates": candidates, "until": now + 600}
            return jsonify({"status": "review", "preview": token, "metadata": proposed, "conflicts": conflicts, "candidates": candidates})
    except OSError:
        return jsonify({"error": "保存失败，现有设置未改变"}), 500
    except (TypeError, ValueError) as error:
        return jsonify({"error": str(error)}), 400

@app.route("/admin/logs", methods=["GET"])
def admin_logs_page():
    return render_template("logs.html", initial=request_logs_snapshot(limit=500))

@app.route("/admin/api/config", methods=["GET", "PUT"])
def admin_config_api():
    if request.method == "GET":
        with CONFIG_LOCK:
            return jsonify(public_configuration())

    try:
        data = require_json_object()
        with CONFIG_LOCK:
            check_revision(data)
            previous_config_revision = configuration_revision()
            updated = dict(CONFIG)
            if "listen" in data:
                listen = str(data["listen"]).strip()
                if ":" not in listen:
                    raise ValueError("listen must use host:port format")
                updated["listen"] = listen
            if "http2" in data:
                updated["http2"] = bool(data["http2"])
            if "mapping_family_matching" in data:
                if type(data["mapping_family_matching"]) is not bool:
                    raise ValueError("mapping_family_matching must be a boolean")
                updated["mapping_family_matching"] = data["mapping_family_matching"]
            if "proxy" in data:
                updated["proxy"] = normalize_proxy(data["proxy"], "proxy")
            if "modelMap" in data:
                mappings = normalize_model_map(data["modelMap"])
                updated["modelMap"] = [{"model": source, "models": targets} for source, targets in mappings.items()]
                updated["channels"] = staged_mapping_imports(data, mappings)
                updated["channels"] = apply_mapping_selections(updated["channels"], data, mappings, family_matching=updated.get("mapping_family_matching", False))
                previous_mappings = parse_model_mappings(CONFIG)
                explicit = {alias for alias in global_selection_aliases() & mappings.keys() if previous_mappings.get(alias) == mappings[alias]}
                for alias, rows in data.get("mapping_selections", {}).items():
                    if rows is None:
                        explicit.discard(alias)
                    else:
                        explicit.add(alias)
                if explicit or "mapping_selection_aliases" in CONFIG:
                    updated["mapping_selection_aliases"] = sorted(explicit)
                updated = mapping_parameter_updates(updated, data, mappings)
            elif data.get("model_imports"):
                raise ValueError("model_imports requires modelMap")
            save_config_update(updated)
            saved_revision = configuration_revision()
            snapshot = public_configuration()
        return jsonify({"status": "saved", "revision": saved_revision, "config": snapshot,
                        "previous_config_revision": previous_config_revision})
    except ModelPreviewConflict as error:
        return jsonify({"error": str(error)}), 409
    except OSError:
        return jsonify({"error": "Unable to save configuration; no runtime changes were applied"}), 500
    except (TypeError, ValueError) as error:
        return jsonify({"error": str(error)}), 400

def public_security_keys():
    return {
        "enabled": bool(configured_api_keys()),
        "keys": [
            {
                "name": entry.get("name", "Unnamed"),
                "prefix": entry.get("prefix", ""),
                "createdAt": entry.get("createdAt"),
                "enabled": entry.get("enabled", True),
            }
            for entry in CONFIG.get("apiKeys", [])
            if isinstance(entry, dict)
        ],
    }


@app.route("/admin/api/security/keys", methods=["GET", "POST"])
def admin_security_keys():
    if request.method == "GET":
        with CONFIG_LOCK:
            return jsonify(public_security_keys())

    try:
        data = require_json_object()
        name = str(data.get("name", "")).strip() or "API Key"
        api_key = str(data.get("key", "")).strip()
        if len(api_key) < 12:
            raise ValueError("API key must contain at least 12 characters")
        key_hash = hash_api_key(api_key)
        if any(
            hmac.compare_digest(entry.get("keyHash", ""), key_hash)
            for entry in CONFIG.get("apiKeys", [])
            if isinstance(entry, dict)
        ):
            raise ValueError("API key already exists")
        entry = {
            "name": name,
            "prefix": api_key[:8],
            "keyHash": key_hash,
            "createdAt": datetime.now(timezone.utc).isoformat(),
            "enabled": True,
        }
        CONFIG.setdefault("apiKeys", []).append(entry)
        session["apiKeyHash"] = key_hash
        session.permanent = True
        save_config()
        return jsonify({"status": "created", "name": name, "prefix": entry["prefix"]}), 201
    except (TypeError, ValueError) as error:
        return jsonify({"error": str(error)}), 400

@app.route("/admin/api/security/keys/<int:index>", methods=["DELETE"])
def admin_security_key_delete(index):
    keys = CONFIG.get("apiKeys", [])
    if index < 0 or index >= len(keys):
        return jsonify({"error": "API key not found"}), 404
    removed = keys.pop(index)
    if session.get("apiKeyHash") == removed.get("keyHash"):
        session.clear()
    save_config()
    return jsonify({"status": "deleted"})

def channel_copy_source(data):
    index = data.get("copy_from")
    if isinstance(index, bool) or not isinstance(index, int):
        raise ValueError("copy_from must be an integer index")
    channels = CONFIG.get("channels", [])
    if index < 0 or index >= len(channels):
        raise ModelPreviewConflict("源渠道已变化，请重新复制")
    source = channels[index]
    if data.get("copy_revision") != configuration_revision(source):
        raise ModelPreviewConflict("源渠道已变化，请重新复制")
    return index, source

@app.route("/admin/api/channels/<int:index>/copy", methods=["POST"])
def admin_channel_copy(index):
    try:
        data = require_json_object()
        with CONFIG_LOCK:
            if index >= len(CONFIG.get("channels", [])):
                return jsonify({"error": "Channel not found"}), 404
            source = CONFIG["channels"][index]
            check_revision(data, source)
            names = {item.get("name") for item in CONFIG["channels"]}
            stem = source["name"] + " 副本"
            name, number = stem, 2
            while name in names:
                name = f"{stem} {number}"
                number += 1
            channel = public_channel(source)
            channel["name"] = name
            return jsonify(channel=channel, copy_from=index,
                           copy_revision=configuration_revision(source),
                           models=[record for record in model_inventory(index) if record["kind"] == "model"])
    except ModelPreviewConflict as error:
        return jsonify({"error": str(error)}), 409
    except (TypeError, ValueError) as error:
        return jsonify({"error": str(error)}), 400

@app.route("/admin/api/channels", methods=["POST"])
def admin_channel_create():
    try:
        with CONFIG_LOCK:
            data = require_json_object()
            index, source = channel_copy_source(data) if "copy_from" in data else (None, None)
            channel = normalize_channel(data, copy.deepcopy(source), index)
            if any(existing.get("name") == channel["name"] for existing in CONFIG.get("channels", [])):
                raise ValueError("Channel name already exists")
            try:
                save_config_update({**CONFIG, "channels": [*CONFIG.get("channels", []), channel]})
            except OSError:
                return jsonify({"error": "Unable to save channel; no runtime changes were applied"}), 500
        return jsonify(public_channel(channel)), 201
    except ModelPreviewConflict as error:
        return jsonify({"error": str(error)}), 409
    except (TypeError, ValueError) as error:
        return jsonify({"error": str(error)}), 400

@app.route("/admin/api/channels/<int:index>", methods=["PUT", "DELETE"])
def admin_channel_detail(index):
    try:
        with CONFIG_LOCK:
            channels = CONFIG.get("channels", [])
            if index < 0 or index >= len(channels):
                return jsonify({"error": "Channel not found"}), 404
            previous = channels[index]
            data = require_json_object() if request.method == "PUT" or request.is_json else {}
            check_revision(data, previous)
            if request.method == "DELETE":
                channels.pop(index)
                try:
                    save_config()
                except OSError:
                    channels.insert(index, previous)
                    return jsonify({"error": "Unable to delete channel; no runtime changes were applied"}), 500
                return jsonify({"status": "deleted"})
            updated = normalize_channel(data, previous, index)
            if any(i != index and channel.get("name") == updated["name"] for i, channel in enumerate(channels)):
                raise ValueError("Channel name already exists")
            channels[index] = updated
            try:
                save_config()
            except OSError:
                channels[index] = previous
                return jsonify({"error": "Unable to save channel; no runtime changes were applied"}), 500
        return jsonify(public_channel(updated))
    except ModelPreviewConflict as error:
        return jsonify({"error": str(error)}), 409
    except (TypeError, ValueError) as error:
        return jsonify({"error": str(error)}), 400

@app.route("/admin/api/channels/<int:index>/enabled", methods=["PUT"])
def admin_channel_enabled(index):
    try:
        data = require_json_object()
        if not isinstance(data.get("enabled"), bool):
            raise ValueError("enabled must be true or false")
        with CONFIG_LOCK:
            channels = copy.deepcopy(CONFIG.get("channels", []))
            if index >= len(channels):
                return jsonify({"error": "Channel not found"}), 404
            channel = channels[index]
            check_revision(data, channel)
            weight = channel.get("weight", 0)
            if data["enabled"] and weight < 0:
                channel["weight"] = max(0, channel.get("enabled_weight", 0))
            elif not data["enabled"] and weight >= 0:
                channel["enabled_weight"] = weight
                channel["weight"] = -1
            save_config_update({**CONFIG, "channels": channels})
        return jsonify({"status": "saved", "enabled": channel["weight"] >= 0})
    except ModelPreviewConflict as error:
        return jsonify({"error": str(error)}), 409
    except OSError:
        return jsonify({"error": "保存失败，渠道状态未改变"}), 500
    except (TypeError, ValueError) as error:
        return jsonify({"error": str(error)}), 400

@app.route("/admin/api/channels/<int:index>/model-map", methods=["PUT"])
def admin_channel_model_map(index):
    try:
        data = require_json_object()
        mappings = normalize_model_map(data.get("modelMap", {}))
        with CONFIG_LOCK:
            if index < 0 or index >= len(CONFIG.get("channels", [])):
                return jsonify({"error": "Channel not found"}), 404
            check_revision(data, CONFIG["channels"][index])
            previous_config_revision = configuration_revision()
            channels = staged_mapping_imports(data, mappings, index)
            channels[index] = {**channels[index], "model_map": mappings}
            # Settings on inherited global aliases are outside this local editor.
            inherited_aliases = set(parse_model_mappings(CONFIG)) - set(parse_model_mappings(CONFIG["channels"][index]))
            channels[index] = mapping_parameter_updates(channels[index], data, mappings, inherited_aliases)
            channels = apply_mapping_selections(channels, data, mappings, index)
            for legacy_key in ("modelMap", "model_mappings", "modelMappings"):
                channels[index].pop(legacy_key, None)
            save_config_update({**CONFIG, "channels": channels})
            saved_revision, config_revision = configuration_revision(channels[index]), configuration_revision()
            snapshot = public_configuration()
        return jsonify({"status": "saved", "modelMap": mappings, "revision": saved_revision, "config_revision": config_revision,
                        "config": snapshot, "previous_config_revision": previous_config_revision})
    except ModelPreviewConflict as error:
        return jsonify({"error": str(error)}), 409
    except OSError:
        return jsonify({"error": "Unable to save mappings; no runtime changes were applied"}), 500
    except (TypeError, ValueError) as error:
        return jsonify({"error": str(error)}), 400

@app.route("/admin/api/logs", methods=["GET", "DELETE"])
def admin_request_logs():
    if request.method == "DELETE":
        with REQUEST_LOG_LOCK:
            REQUEST_LOGS.clear()
            try:
                with open(request_log_path(), "w", encoding="utf-8"):
                    pass
            except OSError as error:
                return jsonify({"error": str(error)}), 500
        return jsonify({"status": "cleared"})

    query = request.args.get("q", "").strip().lower()
    result_filter = request.args.get("result", "all")
    request_type = request.args.get("type", "all")
    try:
        limit = min(500, max(1, int(request.args.get("limit", 200))))
    except ValueError:
        return jsonify({"error": "limit must be an integer"}), 400

    return jsonify(request_logs_snapshot(query, result_filter, request_type, limit))


def request_logs_snapshot(query="", result_filter="all", request_type="all", limit=200):
    with REQUEST_LOG_LOCK:
        all_logs = list(reversed(REQUEST_LOGS))
    filtered = []
    for entry in all_logs:
        failed = entry.get("status", 500) >= 400 or bool(entry.get("error"))
        if result_filter == "success" and failed:
            continue
        if result_filter == "error" and not failed:
            continue
        if result_filter == "rate" and entry.get("status") != 429:
            continue
        if request_type != "all" and entry.get("requestType") != request_type:
            continue
        if query and query not in " ".join(
            str(entry.get(field, ""))
            for field in ("requestModel", "upstreamModel", "channel", "route", "error")
        ).lower():
            continue
        filtered.append(entry)
        if len(filtered) >= limit:
            break
    return {
        "logs": filtered,
        "total": len(all_logs),
        "success": sum(1 for entry in all_logs if entry.get("status", 500) < 400 and not entry.get("error")),
        "error": sum(1 for entry in all_logs if entry.get("status", 500) >= 400 or entry.get("error")),
    }

def fetch_channel_model_records(channel):
    base_url = channel["baseUrl"].rstrip("/")
    versions = ["v1beta", "v1"] if channel.get("type") == "gemini" else ["v1"]
    target_urls = [f"{base_url}/models"] if base_url.endswith(("/v1", "/v1beta")) else [f"{base_url}/{version}/models" for version in versions]
    path_parts = base_url.split("/")
    if len(path_parts) > 3:
        parent_url = "/".join(path_parts[:-1]) + "/v1/models"
        if parent_url not in target_urls:
            target_urls.append(parent_url)
    headers = build_headers({}, channel)
    if channel.get("type") == "claude":
        headers.setdefault("anthropic-version", "2023-06-01")
    last_error = "No models returned"
    for url in target_urls:
        try:
            records, params, seen_pages = {}, {}, set()
            for page in range(20):
                options = {"headers": headers, "timeout": 15, "verify": False, "follow_redirects": False, "proxy": effective_proxy(channel)}
                if channel.get("proxyMode") == "direct":
                    options["trust_env"] = False
                if params:
                    options["params"] = params
                response = httpx.get(url, **options)
                if response.status_code != 200:
                    raise ValueError(f"Upstream model discovery returned HTTP {response.status_code}")
                body = response.json()
                if not isinstance(body, dict):
                    raise ValueError("Invalid upstream model list")
                native_gemini = isinstance(body.get("models"), list) and "data" not in body
                items = body.get("models" if native_gemini else "data", [])
                if not isinstance(items, list):
                    raise ValueError("Invalid upstream model list")
                for item in items:
                    if not isinstance(item, dict):
                        continue
                    identifier = item.get("name") if native_gemini else item.get("id")
                    if isinstance(identifier, str) and identifier.strip() == identifier and 0 < len(identifier) <= 512:
                        records[identifier] = {"id": identifier, "metadata": upstream_model_metadata(item)}
                if len(records) > 10000:
                    raise ValueError("Model list exceeds 10000 entries; use a smaller upstream listing")
                token = body.get("nextPageToken") if native_gemini else (body.get("last_id") if body.get("has_more") else None)
                if token is not None and not isinstance(token, str):
                    raise ValueError("Invalid upstream pagination cursor")
                if not token:
                    if body.get("has_more"):
                        raise ValueError("Upstream pagination did not provide a cursor")
                    if not records:
                        raise ValueError("Upstream returned no models")
                    return list(records.values()), url
                if not isinstance(token, str) or token in seen_pages or page == 19:
                    raise ValueError("Upstream pagination is incomplete; no partial list was imported")
                seen_pages.add(token)
                params = {"pageToken" if native_gemini else "after_id" if channel.get("type") == "claude" else "after": token}
        except ValueError as error:
            # Only fixed messages are returned, never upstream bodies or credentials.
            last_error = str(error) if not isinstance(error, json.JSONDecodeError) else "Invalid upstream model list JSON"
        except Exception:
            last_error = "Unable to fetch upstream model list; check connectivity and channel settings"
    raise ValueError(last_error)

MODEL_PREVIEWS = {}
MODEL_PREVIEW_LOCK = threading.Lock()

class ModelPreviewConflict(ValueError):
    pass

def model_discovery_fingerprint(channel):
    connection = {"baseUrl": str(channel.get("baseUrl", "")).strip().rstrip("/"), "type": channel.get("type"), "apiKey": channel.get("apiKey") or ""}
    connection.update({key: channel.get(key) or {} for key in ("add_headers", "modify_headers")})
    connection["remove_headers"] = channel.get("remove_headers") or []
    connection["proxy"] = effective_proxy(channel)
    connection["trust_env"] = channel.get("proxyMode") != "direct"
    return hashlib.sha256(json.dumps(connection, sort_keys=True, ensure_ascii=True).encode()).hexdigest()

def apply_model_import(channel, selection, existing=None, channel_index=None):
    if not isinstance(selection, dict):
        raise ValueError("model_import must be an object")
    token, models, mode = selection.get("preview"), selection.get("models"), selection.get("mode", "merge")
    if not isinstance(token, str) or not isinstance(models, list) or not models or any(not isinstance(model, str) for model in models):
        raise ValueError("Select at least one fetched model")
    if mode not in ("merge", "replace"):
        raise ValueError("mode must be merge or replace")
    with MODEL_PREVIEW_LOCK:
        snapshot = MODEL_PREVIEWS.get(token)
        if not snapshot or snapshot["until"] <= time.monotonic():
            raise ModelPreviewConflict("Model preview expired; fetch the list again")
        if snapshot["fingerprint"] != model_discovery_fingerprint(channel) or snapshot["channel_name"] != (existing.get("name") if existing is not None else None) or snapshot.get("channel_index") != channel_index:
            raise ModelPreviewConflict("Channel connection changed; fetch the list again before importing")
        if any(model not in snapshot["models"] for model in models):
            raise ValueError("Only models from the fetched preview can be imported")
        selected = {model: snapshot["models"][model] for model in dict.fromkeys(models)}
    previous = channel
    channel = dict(channel)
    channel["models"] = merge_models(list(selected)) if mode == "replace" else merge_models(channel.get("models", []), list(selected))
    channel["missing_upstream_models"] = [model for model in channel["models"] if model not in snapshot["models"]]
    metadata = dict(channel.get("model_metadata", {}))
    for model, record in selected.items():
        metadata[model] = dict(record["metadata"])
    channel["model_metadata"] = metadata
    sources = dict(channel.get("model_metadata_sources", {}))
    for model, record in selected.items():
        sources[model] = dict(record.get("metadata_sources", {}))
    channel["model_metadata_sources"] = sources
    return clean_removed_models(channel, previous)

@app.route("/admin/api/model-discovery", methods=["POST"])
def admin_model_discovery():
    try:
        data = require_json_object()
        index = data.get("channel")
        with CONFIG_LOCK:
            existing = None
            if index is not None:
                if isinstance(index, bool) or not isinstance(index, int):
                    raise ValueError("channel must be an integer index")
                if index < 0 or index >= len(CONFIG.get("channels", [])):
                    return jsonify({"error": "Channel not found"}), 404
                existing = copy.deepcopy(CONFIG["channels"][index])
                check_revision(data, existing)
            connection = {key: data[key] for key in ("baseUrl", "type", "apiKey", "proxy", "proxyMode", "add_headers", "modify_headers", "remove_headers") if key in data}
            if not existing:
                connection["name"] = "Model discovery"
            channel = normalize_channel(connection, existing)
            fingerprint = model_discovery_fingerprint(channel)
        enrich = data.get("enrich", True)
        if not isinstance(enrich, bool):
            raise ValueError("enrich must be true or false")
        records, _ = fetch_channel_model_records(channel)
        warnings, catalog = [], {}
        if enrich:
            try:
                catalog = load_model_catalog()
            except Exception:
                warnings.append("models.dev is unavailable; upstream values are shown and missing fields remain unknown")
        stored, result = {}, []
        catalog_index = model_catalog_index(catalog) if catalog else None
        configured = set(merge_models(channel.get("model", []), channel.get("models", [])))
        for record in records:
            model, upstream = record["id"], record["metadata"]
            catalog_metadata, candidates = catalog_metadata_for_channel(model, channel, catalog, catalog_index) if catalog else ({}, [])
            if len({json.dumps(item["metadata"], sort_keys=True) for item in candidates}) > 1:
                catalog_metadata = {}
            metadata = {**catalog_metadata, **upstream}
            stored[model] = {"id": model, "metadata": metadata}
            sources = {field: "upstream" if field in upstream else "models.dev" for field in metadata}
            stored[model]["metadata_sources"] = dict(sources)
            manual = {**saved_model_metadata(CONFIG, "model_metadata_overrides", model), **saved_model_metadata(channel, "model_metadata_overrides", model)}
            metadata = {**metadata, **manual}
            sources.update({field: "manual" for field in manual})
            result.append({"id": model, "metadata": metadata, "inherited_metadata": stored[model]["metadata"], "metadata_sources": sources, "configured": model in configured})
        token = secrets.token_urlsafe(32)
        with MODEL_PREVIEW_LOCK:
            now = time.monotonic()
            for expired in [key for key, value in MODEL_PREVIEWS.items() if value["until"] <= now]:
                MODEL_PREVIEWS.pop(expired, None)
            if len(MODEL_PREVIEWS) >= 100:
                MODEL_PREVIEWS.pop(next(iter(MODEL_PREVIEWS)))
            MODEL_PREVIEWS[token] = {"until": now + 600, "models": stored, "fingerprint": fingerprint, "channel_name": existing.get("name") if existing is not None else None, "channel_index": index}
        return jsonify({"preview": token, "models": result, "warnings": warnings, "expires_in": 600})
    except ModelPreviewConflict as error:
        return jsonify({"error": str(error)}), 409
    except (TypeError, ValueError) as error:
        return jsonify({"error": str(error)}), 400

@app.route("/admin/api/channels/<int:index>/import-models", methods=["POST"])
def admin_import_channel_models(index):
    try:
        data = require_json_object()
        with CONFIG_LOCK:
            channels = CONFIG.get("channels", [])
            if index < 0 or index >= len(channels):
                return jsonify({"error": "Channel not found"}), 404
            previous = channels[index]
            check_revision(data, previous)
            updated = apply_model_import(previous, data, previous, index)
            updated = clean_removed_models(updated, previous)
            channels[index] = updated
            try:
                save_config()
            except OSError:
                channels[index] = previous
                return jsonify({"error": "Unable to save models; no runtime changes were applied"}), 500
        return jsonify({"status": "imported", "channel": public_channel(channels[index])})
    except ModelPreviewConflict as error:
        return jsonify({"error": str(error)}), 409
    except (TypeError, ValueError) as error:
        return jsonify({"error": str(error)}), 400

def refresh_channel_models(channel):
    try:
        records, url = fetch_channel_model_records(channel)
        with CONFIG_LOCK:
            previous = copy.deepcopy(channel)
            channel["models"] = [record["id"] for record in records]
            channel["model_metadata"] = {record["id"]: record["metadata"] for record in records}
            channel.update(clean_removed_models(channel, previous))
            if channel.get("weight", 0) < 0:
                channel["weight"] = abs(channel["weight"])
        print(f"Updated models for {channel['name']}")
        return True, url
    except ValueError as error:
        last_error = str(error)

    if channel.get("weight", 0) > 0:
        channel["weight"] *= -1
    print(f"Failed to update models for {channel['name']}: {last_error}")
    return False, last_error

@app.route("/admin/api/channels/<int:index>/refresh-models", methods=["POST"])
def admin_channel_refresh_models(index):
    channels = CONFIG.get("channels", [])
    if index < 0 or index >= len(channels):
        return jsonify({"error": "Channel not found"}), 404

    success, detail = refresh_channel_models(channels[index])
    save_config()
    if not success:
        return jsonify({"error": detail, "channel": public_channel(channels[index])}), 502
    return jsonify(
        {
            "status": "updated",
            "source": detail,
            "channel": public_channel(channels[index]),
        }
    )

def run_model_refresh_job(job_id, indices):
    def refresh_one(index):
        channels = CONFIG.get("channels", [])
        if index >= len(channels):
            return index, False, "Channel not found", None
        success, detail = refresh_channel_models(channels[index])
        save_config()
        return index, success, detail, public_channel(channels[index])

    with ThreadPoolExecutor(max_workers=min(3, len(indices) or 1)) as executor:
        futures = {executor.submit(refresh_one, index): index for index in indices}
        for future in as_completed(futures):
            index = futures[future]
            try:
                index, success, detail, channel = future.result()
            except Exception as error:
                success, detail, channel = False, str(error), None
            with MODEL_REFRESH_LOCK:
                job = MODEL_REFRESH_JOBS[job_id]
                job["done"] += 1
                job["success"] += int(success)
                job["failed"] += int(not success)
                job["results"].append(
                    {"index": index, "success": success, "detail": detail, "channel": channel}
                )
    with MODEL_REFRESH_LOCK:
        MODEL_REFRESH_JOBS[job_id]["status"] = "completed"

@app.route("/admin/api/model-refresh-jobs", methods=["POST"])
def admin_model_refresh_jobs_create():
    data = request.get_json(silent=True) or {}
    indices = data.get("indices")
    if indices is None:
        indices = list(range(len(CONFIG.get("channels", []))))
    if not isinstance(indices, list) or any(not isinstance(index, int) for index in indices):
        return jsonify({"error": "indices must be a list of integers"}), 400
    indices = list(dict.fromkeys(index for index in indices if 0 <= index < len(CONFIG.get("channels", []))))
    job_id = uuid4().hex
    with MODEL_REFRESH_LOCK:
        MODEL_REFRESH_JOBS[job_id] = {
            "id": job_id,
            "status": "running",
            "total": len(indices),
            "done": 0,
            "success": 0,
            "failed": 0,
            "results": [],
        }
    threading.Thread(target=run_model_refresh_job, args=(job_id, indices), daemon=True).start()
    return jsonify(copy.deepcopy(MODEL_REFRESH_JOBS[job_id])), 202

@app.route("/admin/api/model-refresh-jobs/<job_id>", methods=["GET"])
def admin_model_refresh_jobs_detail(job_id):
    with MODEL_REFRESH_LOCK:
        job = MODEL_REFRESH_JOBS.get(job_id)
        if not job:
            return jsonify({"error": "Refresh job not found"}), 404
        return jsonify(copy.deepcopy(job))

# 功能1：导入功能 访问示例：/providers/api-keys?v=1&data=ey...
@app.route("/providers/api-keys", methods=["GET"])
def import_handler():
    # raw_url = request.args.get("url")
    raw_url = request.url
    if not raw_url or "data=" not in raw_url:
        return jsonify({"error": "Invalid import URL"}), 400

    try:
        # 解析参数
        parsed = urlparse(raw_url)
        params = parse_qs(parsed.query)
        # 需要取第一个元素
        v_type = params.get("v", [None])[0]  # 获取列表第一个元素，默认为 None
        data_b64 = params.get("data", [None])[0]

        if not data_b64:
            raise ValueError("缺少 data 参数")

        # Base64 解码 (补全填充，还原被URL解码的+号)
        data_b64 = data_b64.replace(" ", "+")
        missing_padding = len(data_b64) % 4
        if missing_padding:
            data_b64 += "=" * (4 - missing_padding)

        decoded_data = json.loads(base64.b64decode(data_b64).decode("utf-8"))

        # 提取要导入的配置信息
        import_base_url = decoded_data.get("baseUrl", "")
        import_api_key = decoded_data.get("apiKey", "")
        import_name = decoded_data.get("name", "Imported")

        # 映射类型: 1=codex, 2=cc, 3=Gemini, 4=oai兼容
        type_map = {
            "1": "openai-responses",
            "2": "claude",
            "3": "gemini",
            "4": "openai-chat",
        }
        target_type = type_map.get(v_type or "", "openai-chat")

        # 重复判断：检查是否已存在相同的 baseUrl、apiKey 和 type
        existing_channels = CONFIG.get("channels", [])
        for channel in existing_channels:
            # 标准化比较（去除末尾斜杠，统一小写）
            existing_url = channel.get("baseUrl", "").rstrip("/").lower()
            existing_key = channel.get("apiKey", "")
            import_url_clean = import_base_url.rstrip("/").lower()
            if (
                existing_url == import_url_clean
                and existing_key == import_api_key
                and channel.get("type") == target_type
            ):
                return jsonify(
                    {
                        "status": "skipped",
                        "message": f"Channel already exists: {channel.get('name', 'Unknown')}",
                        "existing": channel.get("name"),
                    }
                ), 200

        # 名称加type后缀，避免同名冲突
        type_suffix = {
            "openai-responses": "_codex",
            "claude": "_cc",
            "gemini": "_gemini",
            "openai-chat": "_oai",
        }
        suffix = type_suffix.get(target_type, "")
        if suffix and not import_name.endswith(suffix):
            import_name = import_name + suffix

        # 名称重复判断
        for channel in existing_channels:
            if channel.get("name") == import_name:
                return jsonify(
                    {
                        "status": "skipped",
                        "message": f"Channel already exists: {import_name}",
                    }
                ), 200

        # 模版构造
        new_channel = {
            "name": import_name,
            "type": target_type,
            "baseUrl": import_base_url,
            "apiKey": import_api_key,
            "website": "",
            "remark": "",
            "weight": 11,
            "interval": 6,
            "timeout": 66,
            "model": ["gpt-5.5"],  # 默认占位
            "model_map": {},
            "models": [],
            "default": False,
            "add_headers": {},
            "modify_headers": {},
            "remove_headers": [],
        }

        CONFIG["channels"].append(new_channel)
        save_config()
        return jsonify({"status": "success", "added": new_channel["name"]})
    except Exception as e:
        return jsonify({"error": str(e)}), 500

# 功能2：增强 Models 接口
@app.route("/v1/models", methods=["GET"])
def openai_models_entry():
    is_update = request.args.get("u") == "1"

    if is_update:
        for ch in CONFIG["channels"]:
            refresh_channel_models(ch)

        save_config()  # 落地文件
        # CONFIG 已在内存中更新，无需重新 load_config

    # 返回聚合的模型列表
    model_lists = set(parse_model_mappings(CONFIG).keys())
    for ch in CONFIG["channels"]:
        if ch.get("weight", 0) >= 0:
            model_lists.update(ch.get("models", []))
            model_lists.update(merge_models(ch.get("model", [])))
            model_lists.update(parse_model_mappings(ch).keys())

    return jsonify({"object": "list", "data": [
        {"id": model, "object": "model", **model_metadata_record(model)["metadata"]}
        for model in sorted(model_lists)
    ]})

# 转发逻辑
SUCCESS_CACHE = {}

def build_headers(orig, channel):
    remove_set = {h.lower() for h in channel.get("remove_headers", [])}
    headers = {}
    for k, v in orig.items():
        lower_k = k.lower()
        # 不透传来路认证头，避免 httpx 把不同大小写的旧 token 一起发给上游。
        if (
            lower_k in remove_set
            or lower_k in AUTH_HEADER_NAMES
            or lower_k in ("host", "content-length", "accept-encoding")
        ):
            continue
        headers[k] = v
    for k, v in channel.get("modify_headers", {}).items():
        headers[k] = v
    for k, v in channel.get("add_headers", {}).items():
        headers[k] = v
    if not any(k.lower() == "accept-encoding" for k in headers):
        headers["Accept-Encoding"] = "identity"
    headers["Authorization"] = f"Bearer {channel.get('apiKey')}"
    if channel["type"] == "claude":
        headers["x-api-key"] = channel.get("apiKey")
    if channel["type"] == "gemini":
        headers["x-goog-api-key"] = channel.get("apiKey")
    headers["Content-Type"] = "application/json"
    return headers

def build_url(channel, route_path=None):
    base = channel["baseUrl"].rstrip("/")
    # 如果传入route_path且包含#，使用#前的完整路径
    if route_path and "#" in route_path:
        route_path = route_path.split("#")[0]
        return base + route_path
    if channel["type"] == "claude":
        return (
            base + "/v1/messages?beta=true"
            if "beta=true" not in request.full_path
            else base + request.full_path
        )
    elif channel["type"] == "openai-chat":
        return base + "/v1/chat/completions"
    elif channel["type"] == "openai-responses":
        return base + "/v1/responses"
    elif channel["type"] == "gemini":
        return base + "/v1/chat/completions"
    # 多模态路由：直接使用传入的route_path
    if route_path:
        return base + route_path
    return base

def wait_times(ch):
    interval = ch.get("interval", 0)
    if interval > 0:
        print(f"Waiting {interval}s before retrying channel: {ch['name']}")
        time.sleep(interval)

def build_upstream_timeout(channel, body_size):
    base = max(1.0, float(channel.get("timeout", 20)))
    size_mb = max(0, body_size) / (1024 * 1024)
    connect_timeout = float(channel.get("connectTimeout", min(30, max(10, base / 3))))
    write_timeout = float(
        channel.get("writeTimeout", min(600, max(30, base) + size_mb * 20))
    )
    read_timeout = float(
        channel.get("readTimeout", min(900, base + size_mb * 25))
    )
    pool_timeout = float(channel.get("poolTimeout", min(60, max(10, base / 2))))
    return httpx.Timeout(
        connect=connect_timeout,
        write=write_timeout,
        read=read_timeout,
        pool=pool_timeout,
    )

def forward(payload, req_type, route_path=None):
    original_model = payload.get("model", "")
    stream = payload.get("stream", False)
    body_size = request.content_length
    if body_size is None:
        body_size = len(json.dumps(payload, ensure_ascii=False).encode("utf-8"))
    candidates = match_channels(original_model, req_type)

    if not candidates:
        record_request_log(original_model, req_type, None, None, 400, time.monotonic(), "No channel matched", stream)
        return jsonify({"error": "No channel matched"}), 400

    last_error = None
    last_response = None
    selected = select_upstream_attempts(original_model, candidates)
    if not selected:
        retry_after = upstream_retry_after(original_model, candidates)
        return jsonify(
            {
                "error": "All matching upstreams are cooling down",
                "retryAfter": retry_after,
            }
        ), 503, {"Retry-After": str(retry_after)}
    selected_attempts = {
        (channel["name"], upstream_model)
        for channel, upstream_model in selected
    }
    previous_channel = None
    for ch in candidates:
        for candidate_model in ch["_matched_models"]:
            if (ch["name"], candidate_model) not in selected_attempts:
                continue
            print()
            started_at = time.monotonic()
            if previous_channel == ch["name"]:
                wait_times(ch)
            previous_channel = ch["name"]
            try:
                body = dict(payload)
                body["model"] = candidate_model
                print(f"Requesting -> Channel: {ch['name']}, Model: {candidate_model}")
                headers = build_headers(request.headers, ch)
                url = build_url(ch, route_path)
                timeout = build_upstream_timeout(ch, body_size)
                client = httpx.Client(
                    http2=ch.get("http2", False),
                    verify=False,
                    timeout=timeout,
                    proxy=effective_proxy(ch),
                    **({"trust_env": False} if ch.get("proxyMode") == "direct" else {}),
                )
                if stream:
                    req = client.stream("POST", url, headers=headers, json=body)
                    resp = req.__enter__()
                    # print("resp: ", resp)
                    if resp.status_code < 400:
                        clear_upstream_failure(original_model, ch["name"], candidate_model)
                        SUCCESS_CACHE[original_model] = {
                            "channel_name": ch["name"],
                            "model": candidate_model,
                        }

                        request_route = request.path

                        def generate(resp, req, client):
                            response_bytes = 0
                            stream_error = None
                            try:
                                for chunk in resp.iter_bytes():
                                    if chunk:
                                        response_bytes += len(chunk)
                                        yield chunk
                            except httpx.HTTPError as e:
                                stream_error = str(e)
                                print(
                                    f"Stream error: {ch['name']} -> {candidate_model} -> {e}"
                                )
                                mark_upstream_failure(original_model, ch["name"], candidate_model, 599)
                                if original_model in SUCCESS_CACHE:
                                    del SUCCESS_CACHE[original_model]
                            finally:
                                record_request_log(
                                    original_model,
                                    req_type,
                                    ch["name"],
                                    candidate_model,
                                    resp.status_code,
                                    started_at,
                                    stream_error,
                                    stream=True,
                                    response_bytes=response_bytes,
                                    route=request_route,
                                )
                                req.__exit__(None, None, None)
                                client.close()

                        headers_out = {
                            "Content-Type": "text/event-stream",
                            "Cache-Control": "no-cache",
                            "Connection": "keep-alive",
                        }

                        r = Response(
                            generate(resp, req, client),
                            status=resp.status_code,
                            content_type=resp.headers.get("content-type"),
                            headers=headers_out,
                        )
                        # print("resp: ", r.data)
                        return r
                    else:
                        resp.read()
                        last_response = (
                            resp.status_code,
                            resp.content,
                            resp.headers.get("content-type"),
                        )
                        req.__exit__(None, None, None)
                        client.close()
                        print(
                            "Channel Model failed: {} -> {} -> {}".format(
                                ch["name"], candidate_model, resp.text[:200]
                            )
                        )
                        mark_upstream_failure(original_model, ch["name"], candidate_model, resp.status_code)
                        record_request_log(original_model, req_type, ch["name"], candidate_model, resp.status_code, started_at, resp.text, stream=stream, response_bytes=len(resp.content))
                        if original_model in SUCCESS_CACHE:
                            print(f"Cache cleared for {original_model} due to failure.")
                            del SUCCESS_CACHE[original_model]
                        continue
                else:
                    resp = client.post(url, headers=headers, json=body)
                    client.close()

                    if resp.status_code < 400:
                        clear_upstream_failure(original_model, ch["name"], candidate_model)
                        record_request_log(original_model, req_type, ch["name"], candidate_model, resp.status_code, started_at, stream=stream, response_bytes=len(resp.content))
                        SUCCESS_CACHE[original_model] = {
                            "channel_name": ch["name"],
                            "model": candidate_model,
                        }
                        return Response(
                            resp.content,
                            status=resp.status_code,
                            content_type=resp.headers.get("content-type"),
                        )

                    # 如果失败（4xx 或 5xx）
                    print(
                        "Channel Model failed: {} -> {} -> {}".format(
                            ch["name"], candidate_model, resp.text
                        )
                    )
                    last_response = (
                        resp.status_code,
                        resp.content,
                        resp.headers.get("content-type"),
                    )
                    mark_upstream_failure(original_model, ch["name"], candidate_model, resp.status_code)
                    record_request_log(original_model, req_type, ch["name"], candidate_model, resp.status_code, started_at, resp.text, stream=stream, response_bytes=len(resp.content))

                # 🔥 关键：只要当前尝试的模型失败了，就清除缓存，确保下次请求会重新遍历
                if original_model in SUCCESS_CACHE:
                    print(f"Cache cleared for {original_model} due to failure.")
                    del SUCCESS_CACHE[original_model]
            except Exception as e:
                last_error = str(e)
                mark_upstream_failure(original_model, ch["name"], candidate_model, 599)
                record_request_log(original_model, req_type, ch["name"], candidate_model, 599, started_at, last_error, stream=stream)
                if original_model in SUCCESS_CACHE:
                    del SUCCESS_CACHE[original_model]
                print("Error:", last_error)
                # wait_times(ch)
                continue
    if last_response:
        status, content, content_type = last_response
        return Response(content, status=status, content_type=content_type)
    status = 504 if last_error and "timed out" in last_error.lower() else 502
    return jsonify({"error": "All channels failed", "detail": last_error}), status

@app.route("/v1/messages", methods=["POST"])
def claude_entry():
    return forward(request.json, "claude")

@app.route("/v1/chat/completions", methods=["POST"])
def openai_chat_entry():
    return forward(request.json, "openai-chat")

@app.route("/v1/responses", methods=["POST"])
def openai_responses_entry():
    return forward(request.json, "openai-responses")

# ====================================
# 多模态 API 接口
# ====================================
@app.route("/v1/images/generations", methods=["POST"])
def images_generations_entry():
    return forward(request.json, "openai-chat", "/v1/images/generations")

@app.route("/v1/images/edits", methods=["POST"])
def images_edits_entry():
    return forward(request.json, "openai-chat", "/v1/images/edits")

@app.route("/v1/audio/speech", methods=["POST"])
def audio_speech_entry():
    return forward(request.json, "openai-chat", "/v1/audio/speech")

@app.route("/v1/audio/transcriptions", methods=["POST"])
def audio_transcriptions_entry():
    return forward(request.json, "openai-chat", "/v1/audio/transcriptions")

@app.route("/v1/audio/translations", methods=["POST"])
def audio_translations_entry():
    return forward(request.json, "openai-chat", "/v1/audio/translations")

@app.route("/v1/embeddings", methods=["POST"])
def embeddings_entry():
    return forward(request.json, "openai-chat", "/v1/embeddings")

@app.route("/v1/rerank", methods=["POST"])
def rerank_entry():
    return forward(request.json, "openai-chat", "/v1/rerank")

@app.route("/v1/completions", methods=["POST"])
def completions_entry():
    return forward(request.json, "openai-chat", "/v1/completions")

@app.route("/v1/moderations", methods=["POST"])
def moderations_entry():
    return forward(request.json, "openai-chat", "/v1/moderations")

def main():
    global CONFIG, CONFIG_MTIME_NS, CONFIG_FILE_STATE
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", default="config.json")
    parser.add_argument("--reload", action="store_true", help="Enable auto-reload on code changes")
    args = parser.parse_args()
    globals()["CONFIG_PATH"] = os.path.abspath(args.config)
    CONFIG = load_config(CONFIG_PATH)
    CONFIG_FILE_STATE = config_file_state()
    CONFIG_MTIME_NS = CONFIG_FILE_STATE[2]
    if CONFIG.get("adminSessionSecret"):
        app.secret_key = CONFIG["adminSessionSecret"]
    else:
        CONFIG["adminSessionSecret"] = app.secret_key
        save_config()
    load_request_logs()
    start_config_watcher()

    host, port = CONFIG["listen"].split(":")
    print(f"Proxy running on {host}:{port}")
    print(f"Loaded {len(CONFIG['channels'])} channels")
    app.run(host=host, port=int(port), threaded=True, use_reloader=args.reload)

if __name__ == "__main__":
    main()
