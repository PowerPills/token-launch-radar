// Token Launch Radar dashboard — renders window.BOARD (embedded in rows.js)
// fully offline; no network calls. URL params: ?q=&chain=&cat=&verdict=&sort=&detail=<slug>
// Every number shown comes from the data main.ts computed; nothing is hard-coded here.
(function () {
  const B = window.BOARD;
  const meta = B.meta;
  const rows = B.rows;
  const $ = (id) => document.getElementById(id);

  function fmt$(v) {
    if (v == null || isNaN(v)) return "—";
    const a = Math.abs(v);
    if (a >= 1e9) return "$" + (v / 1e9).toFixed(2) + "B";
    if (a >= 1e6) return "$" + (v / 1e6).toFixed(1) + "M";
    if (a >= 1e3) return "$" + (v / 1e3).toFixed(1) + "K";
    return "$" + v.toFixed(0);
  }
  function pct(v) { return (v * 100).toFixed(1) + "%"; }
  function fmtAge(days) {
    if (days == null) return "age unknown";
    if (days >= 365) return "age " + (days / 365).toFixed(1) + "y";
    return "age " + Math.max(0, Math.round(days)) + "d";
  }

  // ---- header
  $("meta-line").textContent =
    "Snapshot " + meta.snapshot.as_of + " · " + meta.snapshot.source +
    " · Universe: " + meta.universe.total + " protocols accounted";
  const u = meta.universe;
  $("badges").innerHTML = [
    [u.total, "accounted"], [u.ranked, "ranked"], [u.withToken, "already have a token"],
    [u.setAside, "set aside"],
  ].map(([n, l]) => `<div class="badge"><b>${n}</b><span>${l}</span></div>`).join("");

  // ---- evidence cards (all figures from meta.validation / meta.display)
  const vv = meta.validation.value, ov = meta.validation.odds;
  const vRand = vv[0], vWalk = vv[1], oRand = ov[0], oWalk = ov[1];
  const farmN = (v) => rows.filter(r => r.verdict === v).length;
  const medW = meta.display.medianRankWidth;
  $("evidence-cards").innerHTML = [
    { t: "Value model — held-out R²", big: vWalk.r2.toFixed(2), p:
      `Walk-forward R² <b>${vWalk.r2.toFixed(2)}</b>, RMSE <b>${vWalk.rmse.toFixed(2)}</b> dex · ` +
      `mean random-split R² <b>${vRand.r2.toFixed(2)}</b> · median miss <b>${vRand.medianMiss.toFixed(1)}×</b>, ` +
      `<b>${(vRand.within3x * 100).toFixed(0)}%</b> within 3× of the true mcap.` },
    { t: "Odds model — held-out AUC", big: oRand.auc.toFixed(2), p:
      `Mean random-split AUC <b>${oRand.auc.toFixed(2)}</b>, Brier <b>${oRand.brier.toFixed(3)}</b> ` +
      `(base rate ${oRand.baseBrier.toFixed(3)}) · walk-forward AUC <b>${oWalk.auc.toFixed(2)}</b>, ` +
      `Brier <b>${oWalk.brier.toFixed(3)}</b> (base ${oWalk.baseBrier.toFixed(3)}).` },
    { t: "Rank stability — 200 bootstraps", big: "±" + medW, p:
      `Median 10–90% rank range is <b>${medW} ranks</b> wide; the top 5 never move. ` +
      `Ranges are shown per row — a rank without a range is a guess, not a measurement.` },
    { t: "Farm verdicts — costed", big: farmN("FARM") + " FARM", p:
      `<b>${farmN("FARM")}</b> FARM · ` +
      `<b>${farmN("MARGINAL")}</b> MARGINAL · ` +
      `<b>${farmN("WAIT")}</b> WAIT. ` +
      `Verdict = net expected $ per active hour on a $1,000 position vs a $30/h hurdle.` },
  ].map(c => `<div class="card"><h3>${c.t}</h3><div class="big">${c.big}</div><p>${c.p}</p></div>`).join("");
  $("caveat").textContent = meta.display.caveat;

  // ---- filters
  const chains = [...new Set(rows.flatMap(r => r.chains))].sort();
  const cats = [...new Set(rows.map(r => r.category))].sort();
  $("f-chain").innerHTML += chains.map(c => `<option>${c}</option>`).join("");
  $("f-cat").innerHTML += cats.map(c => `<option>${c}</option>`).join("");

  const params = new URLSearchParams(location.search);
  const state = {
    q: params.get("q") || "",
    chain: params.get("chain") || "",
    cat: params.get("cat") || "",
    verdict: params.get("verdict") || "",
    sort: params.get("sort") || "ev",
  };
  $("q").value = state.q; $("f-chain").value = state.chain;
  $("f-cat").value = state.cat; $("f-verdict").value = state.verdict; $("f-sort").value = state.sort;

  function filtered() {
    let out = rows.filter(r =>
      (!state.q || r.name.toLowerCase().includes(state.q.toLowerCase())) &&
      (!state.chain || r.chains.includes(state.chain)) &&
      (!state.cat || r.category === state.cat) &&
      (!state.verdict || r.verdict === state.verdict));
    const key = { ev: "expected_value_usd", tvl: "tvl_usd", implied: "implied_mcap_usd", odds: "peer_odds", net: "net_per_hour_usd" }[state.sort];
    out = [...out].sort((a, b) => b[key] - a[key]);
    return out;
  }

  function render() {
    const list = filtered();
    $("count").textContent = list.length + " of " + rows.length + " ranked rows";
    $("rows").innerHTML = list.map(r => `<tr data-slug="${r.slug}">
      <td>${r.rank}</td>
      <td><span class="name">${esc(r.name)}</span><span class="sub2">${fmtAge(r.age_days)} · ${r.chains.length} chain${r.chains.length === 1 ? "" : "s"}</span></td>
      <td>${esc(r.chains.slice(0, 2).join(", "))}${r.chains.length > 2 ? " +" + (r.chains.length - 2) : ""}</td>
      <td>${esc(r.category)}</td>
      <td class="num">${fmt$(r.tvl_usd)}</td>
      <td class="num">${fmt$(r.implied_mcap_usd)}</td>
      <td class="num">${pct(r.peer_odds)}</td>
      <td class="num"><b>${fmt$(r.expected_value_usd)}</b></td>
      <td class="num">#${r.rank_lo}–${r.rank_hi}</td>
      <td><span class="pill ${r.verdict}">${r.verdict}</span></td>
      <td class="num">${r.net_per_hour_usd >= 0 ? "+" : ""}$${r.net_per_hour_usd.toFixed(2)}</td>
    </tr>`).join("");
    $("more").textContent = list.length === 0 ? "No rows match these filters." : "";
    document.querySelectorAll("#rows tr").forEach(tr =>
      tr.addEventListener("click", () => showDetail(tr.dataset.slug)));
  }

  function esc(s) { return String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

  function showDetail(slug) {
    const r = rows.find(x => x.slug === slug);
    if (!r) return;
    document.querySelectorAll("#rows tr").forEach(tr => tr.classList.toggle("sel", tr.dataset.slug === slug));
    const d = $("detail");
    d.hidden = false;
    d.innerHTML = `
      <button class="close" onclick="document.getElementById('detail').hidden=true">Close</button>
      <h2>${esc(r.name)}</h2>
      <p class="dsub">${esc(r.category)} · ${esc(r.chains.join(", "))} · rank #${r.rank} (10–90% range #${r.rank_lo}–${r.rank_hi})</p>
      <div class="dgrid">
        <div class="dcell"><span>TVL</span><b>${fmt$(r.tvl_usd)}</b></div>
        <div class="dcell"><span>Implied mcap at launch</span><b>${fmt$(r.implied_mcap_usd)}</b></div>
        <div class="dcell"><span>Peer odds of a token</span><b>${pct(r.peer_odds)}</b></div>
        <div class="dcell"><span>Expected launch value</span><b>${fmt$(r.expected_value_usd)}</b></div>
        <div class="dcell"><span>Farm verdict</span><b>${r.verdict}</b></div>
        <div class="dcell"><span>Net expected $ / active hour</span><b>${r.net_per_hour_usd >= 0 ? "+" : ""}$${r.net_per_hour_usd.toFixed(2)}</b></div>
      </div>
      <h3>How the numbers are built</h3>
      <div class="formula">${esc(meta.display.valueFormula)} &nbsp;·&nbsp; ${esc(meta.display.oddsFormula)}<br>
      expected value = implied mcap × peer odds &nbsp;·&nbsp; user EV = implied mcap × 5% airdrop pool × ($1,000 / TVL) × peer odds</div>
      <h3>Costed farm plan — $${r.farm_cost_usd.toFixed(2)} gas, ${r.farm_hours} active hours</h3>
      <ol>${r.farm_steps.map(s => `<li>${esc(s)}</li>`).join("")}</ol>
      <p>Hold the position for at least ${r.hold_days} days; user EV on a $1,000 position is <b>$${r.user_ev_usd.toFixed(2)}</b>. Gas figures are approximate Dec-2026 medians — verify before executing.</p>`;
    d.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  ["q", "f-chain", "f-cat", "f-verdict", "f-sort"].forEach(id => {
    $(id).addEventListener("input", () => {
      state.q = $("q").value; state.chain = $("f-chain").value;
      state.cat = $("f-cat").value; state.verdict = $("f-verdict").value; state.sort = $("f-sort").value;
      render();
    });
  });

  // ---- methodology footer (all figures from meta)
  $("method").innerHTML = `
    <p><b>Universe.</b> The sealed snapshot: every DefiLlama protocol with TVL ≥ $5M as of ${meta.snapshot.as_of} (${u.total}). ` +
    `Has-token = mcap_usd, gecko_id or symbol is recorded. ${u.ranked} pre-token protocols are ranked; ` +
    `${u.setAside} are set aside (categories that cannot launch a farmable token, or wrapped/staked products of assets that already trade); ` +
    `${u.withToken} already have a token and are listed for completeness. All ${u.watchlistSize} watchlist protocols are ranked.</p>
    <p><b>Value model.</b> <span class="formula">${esc(meta.display.valueFormula)}</span> ` +
    `Ridge (λ=1) on ${meta.models.value.fitSet}. Walk-forward R² ${vWalk.r2.toFixed(2)} (listed before vs after 2025-06-01), median miss ${vWalk.medianMiss.toFixed(1)}×.</p>
    <p><b>Odds model.</b> <span class="formula">${esc(meta.display.oddsFormula)}</span> ` +
    `on the ${u.total}-protocol universe. Mean random-split AUC ${oRand.auc.toFixed(2)} (Brier ${oRand.brier.toFixed(3)} vs base ${oRand.baseBrier.toFixed(3)}); walk-forward AUC ${oWalk.auc.toFixed(2)} (Brier ${oWalk.brier.toFixed(3)} vs base ${oWalk.baseBrier.toFixed(3)}). Age and category are the strongest signals; 7d growth, chain count and the quadratic term were tested and dropped — they do not improve both held-out splits.</p>
    <p><b>Rank ranges.</b> 200 bootstrap refits of both models; each row shows its 10–90% rank interval.</p>
    <p><b>Farm verdicts.</b> $1,000 position · 5% community allocation at TGE · user share = $1,000 / TVL · gas at approximate Dec-2026 per-chain medians · FARM if net expected $/active hour ≥ $30, MARGINAL if ≥ $0, else WAIT.</p>`;

  render();
  const detailSlug = params.get("detail");
  if (detailSlug) showDetail(detailSlug);
})();
