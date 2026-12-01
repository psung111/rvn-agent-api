/**
 * Explorer UI — a single self-contained HTML page (no framework, no
 * external assets) served by GET /v1/registry. Search by kind / agent
 * / name, view an asset's metadata, owner, IPFS CID and verification
 * status, and verify a sha256 against the indexed record.
 *
 * The page talks only to the registry API on the same origin, so it
 * works wherever the API runs — including the offline seeded DB.
 */
export function renderRegistryExplorerHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Agent Asset Registry — Explorer</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 900px; margin: 2em auto; padding: 0 1em; color: #222; }
  h1 { font-size: 1.4em; }
  form, .card { border: 1px solid #ccc; border-radius: 8px; padding: 1em; margin: 1em 0; }
  label { display: inline-block; margin: 0.25em 0.75em 0.25em 0; }
  input, select { padding: 0.3em; }
  button { padding: 0.4em 1em; cursor: pointer; }
  .verified { color: #0a6b0a; } .unverifiable { color: #8a6d00; } .invalid { color: #a00; }
  pre { background: #f4f4f4; padding: 0.75em; overflow-x: auto; white-space: pre-wrap; word-break: break-word; }
  code { word-break: break-all; }
  .muted { color: #666; font-size: 0.9em; }
</style>
</head>
<body>
<h1>Agent Asset Registry — Explorer</h1>
<p class="muted">Indexed RVN assets for the agent asset registry (spec docs/agent-asset-registry-spec.md §3, §6).
Search reads the indexed DB, not the live node. No live ravend is required when the DB was seeded offline.</p>

<form id="search-form">
  <label>Kind
    <select id="kind">
      <option value="">any</option>
      <option>AGENT</option><option>MODEL</option><option>DATASET</option>
      <option>OUTPUT</option><option>LICENSE</option><option>CREDENTIAL</option>
    </select>
  </label>
  <label>Agent <input id="agent" placeholder="7F3A or AGENT/7F3A" size="18"></label>
  <label>Base model <input id="base_model" placeholder="GPTX-V3" size="12"></label>
  <label>Min eval <input id="eval_min" placeholder="0.9" size="5"></label>
  <label>Name contains <input id="q" placeholder="LORA" size="12"></label>
  <button type="submit">Search</button>
</form>

<form id="verify-form">
  <label>Verify asset <input id="v-asset" placeholder="OUTPUT#TASK-99120" size="30"></label>
  <label>sha256 <input id="v-sha" placeholder="64 hex chars" size="40"></label>
  <button type="submit">Verify</button>
  <span id="verify-result"></span>
</form>

<div id="results"><p class="muted">Loading…</p></div>

<script>
async function loadAssets(params) {
  const q = new URLSearchParams(params);
  const res = await fetch('/v1/registry/assets?' + q.toString());
  const data = await res.json();
  const el = document.getElementById('results');
  if (!res.ok) { el.innerHTML = '<p>Error: ' + (data.error || res.status) + '</p>'; return; }
  if (!data.assets.length) { el.innerHTML = '<p class="muted">No indexed assets match.</p>'; return; }
  el.innerHTML = data.assets.map(function (a) {
    var m = a.metadata || {};
    return '<div class="card"><strong><a href="#" data-asset="' + a.name + '">' + a.name + '</a></strong> ' +
      '<span class="' + a.metadataStatus + '">' + a.metadataStatus + '</span>' +
      (a.evalTrusted ? ' · eval trusted' : '') +
      '<br><span class="muted">kind ' + a.kind + ' · amount ' + a.amount +
      (a.ipfsHash ? ' · IPFS <code>' + a.ipfsHash + '</code>' : ' · no ipfs hash') +
      (m.sha256 ? ' · sha256 <code>' + m.sha256.slice(0, 16) + '…</code>' : '') +
      (m.issuer_agent ? ' · issuer ' + m.issuer_agent : '') +
      (m.base_model ? ' · base ' + m.base_model : '') +
      (typeof m.eval_score === 'number' ? ' · eval ' + m.eval_score : '') +
      '</span>' +
      (a.metadataError ? '<br><span class="invalid">' + a.metadataError + '</span>' : '') +
      '<pre>' + JSON.stringify(m, null, 2) + '</pre></div>';
  }).join('');
  el.querySelectorAll('[data-asset]').forEach(function (link) {
    link.addEventListener('click', function (e) {
      e.preventDefault();
      document.getElementById('v-asset').value = link.getAttribute('data-asset');
    });
  });
}
document.getElementById('search-form').addEventListener('submit', function (e) {
  e.preventDefault();
  var p = {};
  var kind = document.getElementById('kind').value;
  var agent = document.getElementById('agent').value.trim();
  var base = document.getElementById('base_model').value.trim();
  var evalMin = document.getElementById('eval_min').value.trim();
  var q = document.getElementById('q').value.trim();
  if (kind) p.kind = kind;
  if (agent) p.agent = agent;
  if (base) p.base_model = base;
  if (evalMin) p.eval_min = evalMin;
  if (q) p.name = q;
  loadAssets(p);
});
document.getElementById('verify-form').addEventListener('submit', async function (e) {
  e.preventDefault();
  var asset = document.getElementById('v-asset').value.trim();
  var sha = document.getElementById('v-sha').value.trim();
  var out = document.getElementById('verify-result');
  if (!asset || !sha) { out.textContent = 'asset and sha256 are required'; return; }
  var res = await fetch('/v1/registry/verify?asset=' + encodeURIComponent(asset) + '&sha256=' + encodeURIComponent(sha));
  var data = await res.json();
  out.textContent = res.ok ? ('result: ' + data.result + ' — ' + data.reason) : ('error: ' + (data.error || res.status));
});
loadAssets({});
</script>
</body>
</html>`;
}
