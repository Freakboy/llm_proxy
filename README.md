# LLM Proxy

A Python/Flask LLM proxy with channel routing, model mappings, upstream failover,
and a web administration interface.

## Quick Start

```sh
python -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
cp config.example.json config.json
python llm_proxy.py
```

Open `http://127.0.0.1:3838/admin` to configure channels. The example configuration
listens on loopback and has no channels or access keys. Without access keys, the
API and admin interface are accessible without authentication. Configure an
access key on the security page before exposing the service to other machines.

An alternate configuration can be selected with `--config /path/to/config.json`.
Configuration changes are saved to JSON and external file changes are reloaded.

## Administration

- `/admin`: channels, proxy settings, model discovery, and pasted configuration
  or sub2api/CCS link import.
- `/admin/mappings`: global model aliases and per-channel overrides.
- `/admin/models`: legacy URL redirecting to channel management; model lists and
  parameter editing live in channel configuration and mapping configuration.
- `/admin/logs`: request results, response sizes, and full error details.
- `/admin/security`: shared access keys and admin login.

Each page includes its current public data for the first render. Shared styles
and scripts use versioned URLs and browser caching; authenticated pages and APIs
use `private, no-store` so revisiting a tab obtains fresh data. Explicit reloads,
automatic refresh and saves continue to use the administration APIs.
All HTML, CSS and JavaScript files live in `static/`, including page-specific
assets. HTML files are rendered through the administration routes; their current
page data is passed as escaped JSON to the page script. Direct static access is
limited to the listed CSS and JavaScript assets, so template source is not served.

Supported channel types are `openai-chat`, `openai-responses`,
`claude`, and `gemini`. Global and per-channel HTTP(S)/SOCKS proxies are supported.
Channel proxy settings explicitly distinguish keeping the current value,
inheriting the global proxy, no proxy (direct), and a custom proxy. Keeping leaves
stored credentials untouched; inherit clears the channel override; direct clears
the override and bypasses both global and environment proxies for discovery and
forwarded requests. These choices stay in the channel draft until Save. Explicit
choices persist as `proxyMode` (`inherit`, `direct`, or `custom`); old configurations
without it retain their previous behavior. Entering a URL through the legacy
`proxy` API field selects custom, and explicitly clearing it selects inheritance.
Discovery previews bind to the effective proxy and environment-proxy policy.

Paste import extracts only the channel name, upstream base URL, API key, and
protocol from recognized fields. Other copied settings are discarded. Codex
imports read the selected provider and the separate auth key when present.
Parsing runs locally in the browser; saving writes the extracted credentials
to the ignored local configuration file.

## Model Parameters

Model discovery saves supported metadata from the upstream `/v1/models`
response along with model IDs. Context/output limits, text/image/audio/video/PDF
modalities, reasoning, and tool-call support are allowlisted; unrelated upstream
fields are discarded. If the upstream returns only IDs, capabilities remain
unknown rather than being guessed from the model name.

### Current channel-centered model workflow

Model discovery, custom additions and parameter editing are available inside the
channel configuration dialog. These changes stay in the channel draft until
channel save. There is no separate model-management navigation entry; the old
`/admin/models` page redirects to channel management. Channel row actions retain
configuration, copy and enable/disable controls.

“复制” opens an editable, unsaved channel copy with a unique suggested name.
Cancel creates nothing. Save creates the new channel atomically and retains the
source models, mappings, metadata, connection options, API key, proxy and private
headers unless explicitly edited. Secrets are retained server-side, not returned
to the browser. The copy carries the source index and revision; a changed,
removed or shifted source is rejected with 409, so reopen Copy before saving.
Upstream discovery inside the unsaved copy uses the source credentials and binds
its preview to that source; only saving the copy imports those models.

Channel models, mapping aliases, picker settings and custom-model creation share
one parameter form and theme: exact token inputs with shortcuts, input modalities,
reasoning/tools, advanced output modalities, then provenance where available.
Existing-model settings expand inline; custom creation adds an ID field around
the same controls. Checkboxes distinguish unknown (mixed), supported and explicitly
unsupported values; zero output and empty modality sets are retained. Each group
can restore inherited parameters. Scope labels identify which draft is edited,
and edits immediately show unsaved feedback. Cancel does not persist changes.
The copy icon beside each model ID copies its complete original ID verbatim,
even when the displayed text is truncated (unlike channel Copy). The adjacent
“获取参数” button retrieves parameters for that specific model into its draft,
fills missing fields without overwriting explicit values, and does not save.
Output types are available under advanced settings. “恢复自动参数” removes the
current manual overrides and returns to inherited values.
The channel list also provides select/clear-current-results controls and a live
selection count. Selections survive search filters. “删除所选” confirms once for
the batch and stages deletion until channel Save; cancellation preserves the
selection and stored settings. Referenced models can also be deleted: confirmation
lists affected aliases but does not block the operation. Deletion clears only the
chosen channel models, their metadata/provenance/overrides and draft imports;
mapping rules and alias parameters remain intact. Deleted explicit local targets
are recorded in `removed_model_ids`, preventing invisible routing to removed IDs
while preserving legacy hidden targets that were never deleted. Re-adding the
model clears its tombstone. A mapping without usable targets shows a warning.
“补全缺失参数” batches incomplete models, or only the selected incomplete models,
queries catalog metadata and fills missing fields without replacing known or
manually edited values. Results stay in the draft; the channel save commits them.
Counts distinguish complete, partial, pending confirmation, unmatched and failed
results. Missing fields remain visible. Different catalog candidates are not
automatically combined: expand “选择补全候选” on that model to inspect provider,
original ID and parameters. Applying a candidate fills missing fields by default;
replacing existing values requires an explicit checkbox and confirmation.
Upstream, catalog-reference and manual provenance is displayed and retained.

Mapping rows expose a “选择参数来源” entry: **single-select one real channel model
and assign its complete parameter snapshot to the alias**. No edits are necessary
before assigning it. The picker does not change the routing rule, route selections,
channel enabled state or source metadata. Unknown fields remain unknown in the
snapshot; false, zero and empty modality sets remain explicit. Sources are shown
per channel with their complete original IDs, restricted to the current draft's
matched routing targets and preserved route selections, including matching
disabled-channel sources that can supply parameters without being enabled.
Local overrides and non-deleted hidden explicit targets are respected. Search
and channel filters only narrow those sources; unrelated models and other
aliases are not offered. Changing the draft route updates the available sources.
Editing or retrieving parameters selects that source, and picker cancellation
discards its edits. Batch creation remains separate and multi-select: each selected
model creates one alias rather than combining parameters from several models.
By default, global and channel mappings match only the explicitly listed complete
model IDs, with case-sensitive equality. Provider namespaces and hyphen-delimited
suffixes are not expanded: `dp` targeting only `deepseek-v4.1-flash` does not include
`deepseek-ai/deepseek-v4.1-flash`, `deeprelay/deepseek-v4.1-flash`, or
`deepseek-v4.1-flash-1017`. List every desired ID separately. Global mappings
resolve those exact IDs against each channel's model inventory; channel mappings
remain explicit overrides, including non-deleted hidden targets. Existing mapping
lists are not rewritten or expanded when upgrading. Routing always sends the
complete original upstream ID. Each global row previews matched models and
enabled-channel counts. Parameter assignment preserves the configured matching rule.
The global mappings panel has an **允许前缀和后缀匹配** switch, stored as
`mapping_family_matching` (boolean, default `false`). Enabling it restores family
matching for global rules: bare targets match provider namespaces and `-suffix`
variants, while qualified targets stay in their namespace and allow `-suffix`
variants. Channel overrides remain exact. The switch updates previews and parameter
sources in the draft, and takes effect only after **保存全局映射**. Discard restores
the saved setting; saving a channel does not commit a pending global switch change.
Routing, metadata aggregation, catalog target resolution and model-reference warnings
all follow the saved setting. Existing explicit route selections still restrict matches.
Legacy exact route choices are stored per channel as `global_mapping_selections` (global rules)
or `mapping_selections` (local rules), keyed by alias with original upstream IDs.
Absent keys allow all targets matched by the configured mode unless the global alias is in the persisted
`mapping_selection_aliases` set; for explicit aliases, new channels are excluded
until selected. Empty arrays explicitly disable that alias on the channel.
Deselected rows remain excluded. These values
travel with their channel during rename/copy/deletion of other channels. Editing
the rule resets its selection to automatic matching. Existing channel overrides
remain effective. Parameter-only saves preserve existing route choices and do not
automatically migrate them. Change the target rule deliberately to return that
row to automatic matching.
Both mapping rows and source models provide inline “设置” and “获取参数” actions,
including for unsaved aliases. On an alias, “获取参数” opens the single-source
picker. Source retrieval uses that concrete model and channel/provider context,
never the friendly alias name. Conflicting catalog candidates require a choice;
retrieval fills missing source-copy values by default, while replacement requires
confirmation. Applying the source stages a complete independent snapshot until
mapping Save; it does not fetch/import upstream models. Manage model discovery
in channel configuration first. Manual alias edits also stay in the draft until
Save. Full “恢复自动参数” removes the snapshot mode and returns to inherited values;
per-field reset within a snapshot makes only that field unknown.

Disabling a channel stores the previous nonnegative weight and sets weight to
`-1`; enabling restores that weight. Proxy status, mode, URL, timeout and request
interval are grouped together **below model configuration**, under advanced
connection settings. Preserve/inherit/direct/custom semantics are unchanged.
The admin inventory includes disabled-channel models,
but routing excludes disabled channels.

Channel counts and previews include both manually added and discovered models.
Adding a model appends it without replacing existing models. Channel edits stay
in the draft until channel save, and reopening the editor starts a fresh draft.

Mapping parameters can be edited before the alias is saved and are committed
atomically with the mapping using `mapping_parameters` and
`mapping_parameter_modes` (`inherit` or `snapshot`). Snapshot modes are stored in
`mapping_metadata_modes`; existing aliases remain inherited unless explicitly
assigned a snapshot. Renaming preserves parameters and mode; removing an alias
prunes its saved snapshot. Saves return an atomic public configuration and revision.
A successful local channel save advances a compatible pending global draft, but
external changes never silently rebase stale drafts. Failed saves retain edits
for retry; reloading changed configuration asks before discarding dirty drafts.
Channels, mappings and logs share `static/console-ui.css`: compact aligned lists,
selected-row backgrounds, expandable settings, blue primary actions, persistent
draft warnings and local save errors. Picker controls/footer stay fixed while
results scroll; mobile rows stack rather than force a wide table.

Request logs emphasize alias → channel → original upstream ID, with visible
success/rate-limit/error badges, error summaries, copyable details and a pause/
refresh indicator. Statistics are clickable filters. Each row is an upstream
attempt, not necessarily the final outcome of the client request. A streaming
error counts as a failed attempt even when its HTTP status is 200. Reading
details pauses automatic refresh without discarding the current view.

Inline settings start with effective values and preserve existing manual values.
Batch completion prefers the current provider endpoint, explicit provider namespace
or canonical vendor. Only unambiguous parameters fill missing fields automatically,
including when manual edits occur during a query. Failed queries
never invent capacities or save configuration.

By default, mapped aliases inherit their matched concrete upstream targets.
Multiple active targets use minimum token
limits and intersected capabilities, and a field stays unknown if any target
does not report it. Global overrides apply across channels; channel overrides
take precedence when resolving that channel. Defaults are applied per source before
aggregation, so global and channel views use the same precedence. Disabled channels
do not affect global summaries. Independent snapshots do not inherit unknown fields
from routed models. Explicit alias parameters can advertise capabilities beyond
those of routed targets, so verify that all routed targets actually support them.

Optional models.dev lookup fetches the public catalog without channel keys or
client authorization headers. It prefers exact IDs, then metadata-only lookup
normalization (case, provider namespace, and `@` versus `-`); version/date and
parameter-size suffixes are preserved. The actual upstream request ID is never
rewritten. Alias lookups resolve the concrete mapped upstream names. Lookup
results fill the draft; save after checking the actual upstream limits.

## Fetch and Select Models

Channel editing and mapping selection use the shared model list and selection
components. Fetch, add custom IDs, and remove models inside channel configuration.
The channel editor's model section also works before
saving a new channel and uses the current connection fields. Fetching is a
preview: it does not save configuration, alter channel weight, or automatically
import the returned models.

The selection dialog shows each original model ID and configured origin in compact
rows; capacity/capability details live in expandable settings. Search, selected-only filtering,
and select/clear visible results retain choices across filters. Existing models
are preselected; new channels start with no selected models.

Public catalog enrichment can be turned off. When enabled it fills only missing
upstream fields by model name, preferring the same provider endpoint, explicit
provider namespace, or canonical vendor. Equally plausible conflicting matches
remain unknown until a candidate is selected through completion. Manual overrides
remain highest priority.
Catalog outages do not block fetching the upstream list; unknown values remain
unknown.

Apply imports only the checked IDs and their allowlisted metadata, merging with
existing IDs. Remove models explicitly from the list; references are warnings,
not deletion blockers. Manual custom models survive later
discovery. Applying from the channel editor fills the draft and requires saving
the channel, including local parameter edits. Previews expire after ten minutes and must be
fetched again if the connection or originating channel changes. Unselected
upstream metadata is not imported, and original response bodies are not stored.

The explicit bulk **Update All Models** action remains a direct synchronization
of all returned models, separate from the interactive per-channel picker.

## Mapping Selection

Each mapping row can search and select multiple upstream targets using the same
model picker, restricted to the current rule's results. Legacy explicit local
hidden targets remain selectable unless deliberately deleted. Batch import first
selects models, then previews editable aliases; duplicate aliases are rejected
without overwriting existing rows. Both operations modify only mapping drafts.

Selection, inline parameters and batch-created aliases stay in the mapping draft
until Save; parameters can be edited before a new alias is saved. Global and
per-channel drafts are independent, and switching channels preserves them.
Channel edits and mapping saves carry revision preconditions. Concurrent changes
return 409 instead of overwriting newer settings or writing to a shifted channel.
Reloading changed configuration requires explicit confirmation before discarding
modified drafts. Direct replacement imports also enforce model-reference checks.

Configuration stores discovered fields in each channel's `model_metadata` and
source-model manual values in `model_metadata_overrides` (globally or per channel).
Alias-only overrides are separate in `mapping_metadata_overrides` and are saved
atomically via `mapping_parameters`. Inline mapping edits persist only changed
fields; other fields continue inheriting target metadata. Legacy alias-only
settings remain readable without rewriting production configuration. A legacy
override whose name is also a configured upstream ID remains a source override;
set alias-specific values through the mapping picker to disambiguate it.
Supported
metadata fields are `context_length`, `max_output_tokens`, `input_modalities`,
`output_modalities`, `reasoning`, and `tool_call`. Missing fields mean unknown
or inherited; `false`, `0` output tokens, and empty modality lists are explicit
values. `/v1/models` exposes known effective fields on the original ID or alias.
This describes capabilities; it does not convert request protocols or enforce
token limits on forwarded requests.

Local configuration, request logs, backups, and generated files are excluded
from Git. Keep upstream credentials in the local configuration, not in source.

Development regression scripts may be kept locally in the ignored `tests/`
directory. They are not distributed with the repository or required to run the
service.
