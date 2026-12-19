/*
 * Bornes VE — plus.js (v1.34)
 * Fonctions « voiture » ajoutées par-dessus app.js (chargé après lui, partage
 * ses variables globales : searchRaw, currentStations, myStations, userPos…).
 *
 *   1. Profil véhicule (Model Y par défaut) : prises compatibles + puissance
 *      réellement acceptée (plafond DC / AC de la voiture).
 *   2. Coût et durée d'une recharge 20→80 % sur chaque borne, comparés à la maison.
 *   3. Lien Home Assistant (même URL + jeton que la sauvegarde) : batterie,
 *      autonomie et position de la voiture → badge « à portée », recherche
 *      autour de la voiture, capacité batterie et prix maison lus dans HA.
 *   4. Avis perso par borne (parfaite / OK / lente / en panne, daté).
 *   5. Historique des recharges + totaux mensuels, publiés dans HA
 *      (sensor.bornes_ve_recharges) pour les bilans.
 *   6. Bornes sur un trajet (géocodage BAN + itinéraire OSRM + couloir).
 *   7. Cache hors ligne des dernières recherches.
 */
'use strict';

// ---------- stockage ----------
const VEH_KEY = 'bornesVehicule:v1';
const CAR_KEY = 'bornesVoiture:v1';     // dernier relevé HA (régénérable)
const AVIS_KEY = 'bornesAvis:v1';
const RECH_KEY = 'bornesRecharges:v1';
const CACHE_KEY = 'bornesCache:v1';     // résultats de recherche (régénérable)
const SHOW_OTHERS_KEY = 'bornesShowOthers';

function lsGet(k, def) {
  try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? def : v; }
  catch (e) { return def; }
}
function lsSet(k, v) {
  try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; }
}

// ---------- 1. profil véhicule ----------
const VEH_DEFAULT = {
  nom: 'Tesla Model Y',
  capKwh: 60,          // capacité utile (lue dans HA si dispo : input_number.tesla_capacite_kwh)
  dcMax: 175,          // kW max en courant continu (Model Y Propulsion ; Grande Autonomie = 250)
  acMax: 11,           // kW max en courant alternatif (chargeur embarqué)
  conso: 16,           // kWh/100 km (pour l'autonomie si HA absent)
  prixDefaut: 0.45,    // €/kWh utilisé quand la borne n'a pas de prix connu
  prixMaison: 0.15,    // €/kWh à la maison (lu dans HA : input_number.solaire_prix_achat_kwh)
  plugs: ['CCS Combo', 'Type 2'],
  onlyCompat: true,    // filtre « compatible avec ma voiture » actif par défaut
  onlyReach: false,    // filtre « à portée de ma batterie »
};
let vehicle = Object.assign({}, VEH_DEFAULT, lsGet(VEH_KEY, {}));
function saveVehicle() { lsSet(VEH_KEY, vehicle); }

const DC_PLUGS = ['CCS Combo', 'CHAdeMO'];
// Borne en courant continu ? (prise DC + puissance au-dessus d'une borne AC)
function isDC(s) {
  return (s.connectors || []).some(c => DC_PLUGS.includes(c)) && num(s.puissance) > 22;
}
// Prises de la borne utilisables par la voiture. Base sans prise renseignée →
// on ne l'exclut pas (inconnu ≠ incompatible).
function isCompatible(s) {
  const c = s.connectors || [];
  if (!c.length) return true;
  return c.some(x => vehicle.plugs.includes(x));
}
// Puissance réellement reçue par la voiture (plafond DC ou AC du véhicule).
function effPower(s) {
  const p = num(s.puissance);
  if (!p) return 0;
  return Math.min(p, isDC(s) ? vehicle.dcMax : vehicle.acMax);
}

// ---------- 2. coût / durée 20→80 % ----------
// Prix au kWh d'une borne : mon prix perso > tarif standard réseau (Lidl/Izivia)
// > prix par défaut du profil. Renvoie {kwh, session, min, src}.
function stationPrice(s, it) {
  const p = it && it.price;
  if (p && p.type === 'free') return { kwh: 0, src: 'gratuit' };
  if (p && p.type === 'kwh' && p.value > 0) return { kwh: p.value, src: 'mon prix' };
  if (p && p.type === 'session' && p.value > 0) return { session: p.value, src: 'mon prix' };
  if (p && p.type === 'min' && p.value > 0) return { min: p.value, src: 'mon prix' };
  if (s.gratuit) return { kwh: 0, src: 'gratuit' };
  const ops = (s.operateurs && s.operateurs.length ? s.operateurs : [s.operateur]).concat([s.nom]);
  if (ops.some(o => /lidl/i.test(o || ''))) return { kwh: isDC(s) ? 0.39 : 0.29, src: 'tarif Lidl' };
  if (ops.some(o => /izivia/i.test(o || ''))) return { kwh: 0.35, src: 'tarif Izivia' };
  return { kwh: vehicle.prixDefaut, src: 'prix par défaut' };
}
// Estimation 20→80 % : énergie batterie = 60 % de la capacité ; pertes ~8 % en
// DC, ~12 % en AC ; puissance moyenne ≈ 65 % du pic en DC (courbe qui baisse).
function chargeEstimate(s, it) {
  const pw = effPower(s);
  if (!pw) return null;
  const dc = isDC(s);
  const batt = vehicle.capKwh * 0.6;
  const grid = batt / (dc ? 0.92 : 0.88);
  const avg = dc ? pw * 0.65 : pw * 0.95;
  const minutes = batt / avg * 60;
  const pr = stationPrice(s, it);
  let cost;
  if (pr.kwh != null) cost = grid * pr.kwh;
  else if (pr.session != null) cost = pr.session;
  else cost = pr.min * minutes;
  return { kwh: grid, minutes, cost, src: pr.src, home: grid * vehicle.prixMaison };
}
function fmtMin(m) {
  if (m < 60) return '~' + Math.round(m / 5) * 5 + ' min';
  const h = Math.floor(m / 60), r = Math.round((m % 60) / 10) * 10;
  return '~' + h + ' h' + (r ? String(r).padStart(2, '0') : '');
}
function fmtEur(v) { return v.toFixed(2).replace('.', ',') + ' €'; }

// ---------- 3. Home Assistant (voiture) ----------
let car = lsGet(CAR_KEY, null);   // {soc, range, lat, lon, maj, lu}
function haCfg() { return lsGet('bornes-ve.ha', {}) || {}; }
function haReady() { const c = haCfg(); return !!(c.url && c.token); }
// Requête HA : plugin natif en APK (pas de CORS), fetch sinon.
async function haReq(path, opt) {
  const c = haCfg();
  if (!c.url || !c.token) throw new Error('Home Assistant non configuré');
  opt = opt || {};
  const headers = { Authorization: 'Bearer ' + c.token, 'Content-Type': 'application/json' };
  const C = window.Capacitor;
  const H = C && C.isNativePlatform && C.isNativePlatform() && C.Plugins && C.Plugins.CapacitorHttp;
  if (H) {
    const r = await H.request({ url: c.url + path, method: opt.method || 'GET', headers,
      data: opt.body || undefined, connectTimeout: 12000, readTimeout: 20000 });
    if (r.status >= 400) throw new Error('HTTP ' + r.status);
    return typeof r.data === 'string' ? (r.data ? JSON.parse(r.data) : null) : r.data;
  }
  const r = await fetch(c.url + path, { method: opt.method || 'GET', headers,
    body: opt.body ? JSON.stringify(opt.body) : undefined });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.status === 204 ? null : r.json();
}
async function haState(id) {
  try { return await haReq('/api/states/' + id); } catch (e) { if (/404/.test(e.message)) return null; throw e; }
}
// Lit batterie / autonomie / position (capteurs « mémoire » : gardent la dernière
// valeur même voiture endormie) + capacité batterie + prix maison.
async function loadCar(silent) {
  if (!haReady()) { if (!silent) setCarStatus('⚠️ Renseigne Home Assistant (section Sauvegarde ci-dessous).'); return; }
  if (!silent) setCarStatus('⏳ Lecture de la voiture dans Home Assistant…');
  try {
    const [soc, rng, pos, cap, prix] = await Promise.all([
      haState('sensor.tesla_memoire_batterie'), haState('sensor.tesla_memoire_autonomie'),
      haState('sensor.tesla_memoire_position'), haState('input_number.tesla_capacite_kwh'),
      haState('input_number.solaire_prix_achat_kwh'),
    ]);
    const n = st => (st && isFinite(parseFloat(st.state))) ? parseFloat(st.state) : null;
    const a = (pos && pos.attributes) || {};
    car = {
      soc: n(soc), range: n(rng),
      lat: isFinite(a.latitude) ? a.latitude : null, lon: isFinite(a.longitude) ? a.longitude : null,
      lieu: pos && pos.state, maj: (soc && soc.attributes && soc.attributes.maj) || (soc && soc.last_updated) || '',
      lu: new Date().toISOString(),
    };
    lsSet(CAR_KEY, car);
    if (n(cap)) vehicle.capKwh = n(cap);
    if (n(prix)) vehicle.prixMaison = n(prix);
    saveVehicle();
    fillVehicleForm();
    setCarStatus('✅ Voiture lue : ' + carSummary());
  } catch (e) {
    setCarStatus('⚠️ Lecture HA impossible (' + (e.message || e) + ').');
  }
  renderCarBar();
  if (searchRaw.length) renderResults();
  renderMine();
}
function carAge() {
  if (!car || !car.maj) return '';
  const d = new Date(car.maj);
  if (isNaN(d)) return '';
  const today = new Date().toDateString() === d.toDateString();
  return (today ? '' : d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' }) + ' ') +
    d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
}
function carSummary() {
  if (!car) return '';
  const p = [];
  if (car.soc != null) p.push('🔋 ' + Math.round(car.soc) + ' %');
  if (car.range != null) p.push(Math.round(car.range) + ' km');
  if (car.lieu === 'home') p.push('🏠 à la maison');
  const age = carAge();
  if (age) p.push('relevé ' + age);
  return p.join(' · ');
}
// Autonomie utilisable : HA (affichée par la voiture) sinon rien. Marge 10 %.
function carRangeKm() { return car && car.range != null ? car.range * 0.9 : null; }
// Distance route ≈ vol d'oiseau × 1,3.
function carToStationKm(s) {
  if (!car || car.lat == null) return null;
  const d = distKm(car.lat, car.lon, num(s.lat), num(s.lon));
  return d == null ? null : d * 1.3;
}
function inReach(s) {
  const r = carRangeKm(), d = carToStationKm(s);
  if (r == null || d == null) return null;
  return d <= r;
}
function setCarStatus(t) { const e = el('carStatus'); if (e) e.textContent = t; }
function renderCarBar() {
  const bar = el('carBar');
  if (!bar) return;
  if (!car || car.soc == null) { bar.hidden = true; return; }
  bar.hidden = false;
  el('carBarTxt').textContent = '🚗 ' + carSummary();
  el('carAroundBtn').hidden = car.lat == null;
  el('superBtn').hidden = !haReady();
  el('reachChip').hidden = carRangeKm() == null;
}
async function searchAroundCar() {
  if (!car || car.lat == null) return;
  userPos = { lat: car.lat, lon: car.lon };
  el('communeInput').value = '';
  loadAround();
}

// ---------- 4. avis perso ----------
let avis = lsGet(AVIS_KEY, {});
const AVIS = {
  great: { t: '🤩 parfaite', c: 'great' },
  ok: { t: '👍 OK', c: 'ok' },
  slow: { t: '🐢 lente', c: 'slow' },
  broken: { t: '⛔ en panne', c: 'broken' },
};
function avisOf(id) { return avis[id] || null; }
function setAvis(id, kind) {
  const prev = avis[id] || {};
  if (prev.s === kind) {                                     // re-tap = retirer la note
    if (prev.n) avis[id] = { n: prev.n, d: prev.d }; else delete avis[id];
  } else avis[id] = { s: kind, n: prev.n || '', d: new Date().toISOString().slice(0, 10) };
  lsSet(AVIS_KEY, avis);
}
// Remarque libre (badge, place de parking, câble court…), datée.
function editRemark(id) {
  const prev = avis[id] || {};
  const t = prompt('Ta remarque sur cette borne (vide = effacer) :', prev.n || '');
  if (t == null) return false;
  const n = t.trim();
  if (!n && !prev.s) delete avis[id];
  else avis[id] = Object.assign({}, prev, { n, d: new Date().toISOString().slice(0, 10) });
  lsSet(AVIS_KEY, avis);
  return true;
}
function fmtDay(iso) {
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' });
}

// ---------- accroches pour card() (app.js) ----------
// Éléments de la ligne résumé (toujours visible).
function cardExtraSummary(s, aid) {
  const out = [];
  if (routeInfo && s.routeKm != null) out.unshift('🛣️ km ' + Math.round(s.routeKm));
  const r = inReach(s);
  if (r === false) out.push('<span class="sum-warn">🔋 hors portée</span>');
  const sb = superBadge(s);
  if (sb) out.push(sb);
  const a = avisOf(aid);
  if (a && AVIS[a.s]) out.push(`<span class="sum-avis ${AVIS[a.s].c}">${AVIS[a.s].t}</span>`);
  if (a && a.n) out.push('💬');
  return out;
}
// Puissance affichée : celle que la voiture reçoit vraiment (si plafonnée).
function powerLabel(s) {
  const p = num(s.puissance);
  if (!p) return '';
  const e = effPower(s);
  return e && e < p ? `⚡ ${p} kW <span class="muted">(${e} pour ta voiture)</span>` : '⚡ ' + p + ' kW';
}
// Bloc ajouté dans le corps dépliable : coût 20→80 %, avis.
function cardExtraBody(s, aid, it) {
  let h = '';
  const est = chargeEstimate(s, it);
  if (est) {
    const cmp = est.cost > 0 && vehicle.prixMaison > 0
      ? ` · maison ${fmtEur(est.home)}` : '';
    h += `<div class="estim">🔋 20→80 % ≈ <b>${est.cost === 0 ? 'gratuit' : fmtEur(est.cost)}</b> · ${fmtMin(est.minutes)}
      <span class="muted">(${Math.round(est.kwh)} kWh, ${esc(est.src)}${cmp})</span></div>`;
  }
  if (!isCompatible(s)) h += '<div class="estim warn">⚠️ Prise non compatible avec ta voiture</div>';
  const a = avisOf(aid);
  h += `<div class="avis-row"><span class="lbl">Mon avis${a ? ' (' + fmtDay(a.d) + ')' : ''} :</span>` +
    Object.entries(AVIS).map(([k, v]) =>
      `<button class="avis-btn${a && a.s === k ? ' on ' + v.c : ''}" data-avis="${esc(aid)}" data-kind="${k}">${v.t}</button>`
    ).join('') + `<button class="avis-btn" data-remark="${esc(aid)}">✏️ ${a && a.n ? 'Modifier' : 'Remarque'}</button></div>`;
  if (a && a.n) h += `<div class="remark">💬 ${esc(a.n)}</div>`;
  if (ocmKey() && s.lat && s.lon) h += `<button class="btn-ocm" data-ocm="${esc(aid)}">💬 Avis publics</button>`;
  return h;
}
function wirePlus(root) {
  const redraw = () => { if (root.id === 'searchList') renderResults(); else renderMine(); };
  root.querySelectorAll('[data-avis]').forEach(b => b.onclick = () => { setAvis(b.dataset.avis, b.dataset.kind); redraw(); });
  root.querySelectorAll('[data-remark]').forEach(b => b.onclick = () => { if (editRemark(b.dataset.remark)) redraw(); });
  root.querySelectorAll('[data-ocm]').forEach(b => b.onclick = () => openOcm(b.dataset.ocm));
}

// ---------- avis publics : Open Charge Map (clé gratuite requise) ----------
// Base collaborative mondiale : commentaires, notes /5 et signalements
// (« fonctionne », « en panne »…) laissés par les utilisateurs.
function ocmKey() { try { return (localStorage.getItem('ocmKey') || '').trim(); } catch (e) { return ''; } }
// GET JSON : plugin natif en APK (pas de souci de CORS), fetch sinon.
async function getJson(url, headers) {
  const C = window.Capacitor;
  const H = C && C.isNativePlatform && C.isNativePlatform() && C.Plugins && C.Plugins.CapacitorHttp;
  if (H) {
    const r = await H.request({ url, method: 'GET', headers: headers || {}, connectTimeout: 12000, readTimeout: 20000 });
    if (r.status >= 400) throw new Error('HTTP ' + r.status);
    return typeof r.data === 'string' ? JSON.parse(r.data) : r.data;
  }
  const r = await fetch(url, { headers: headers || {} });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
async function ocmFetch(s) {
  const u = 'https://api.openchargemap.io/v3/poi/?output=json&includecomments=true&maxresults=5' +
    '&distance=0.25&distanceunit=KM&latitude=' + num(s.lat) + '&longitude=' + num(s.lon);
  const pois = await getJson(u, { 'X-API-Key': ocmKey() });
  return (pois || []).map(p => ({
    titre: (p.AddressInfo && p.AddressInfo.Title) || 'Borne',
    dist: p.AddressInfo && p.AddressInfo.Distance,
    statut: p.StatusType && p.StatusType.Title,
    maj: p.DateLastStatusUpdate || p.DateLastVerified || '',
    url: p.ID ? 'https://map.openchargemap.io/?id=' + p.ID : '',
    comments: (p.UserComments || []).map(c => ({
      qui: c.UserName || 'anonyme', texte: c.Comment || '', note: c.Rating,
      date: c.DateCreated || '', etat: c.CheckinStatusType && c.CheckinStatusType.Title,
      ok: c.CheckinStatusType ? c.CheckinStatusType.IsPositive : null,
    })).sort((a, b) => String(b.date).localeCompare(String(a.date))),
  }));
}
async function openOcm(id) {
  const s = stationById(id);
  if (!s) return;
  el('cpTitle').textContent = '💬 ' + (s.nom || 'Avis publics');
  el('cpSub').textContent = 'Avis et signalements Open Charge Map à moins de 250 m.';
  el('cpList').innerHTML = '<p class="cp-note">⏳ Récupération des avis…</p>';
  el('cpModal').hidden = false;
  try {
    const pois = await ocmFetch(s);
    const nbCom = pois.reduce((a, p) => a + p.comments.length, 0);
    if (!pois.length) { el('cpList').innerHTML = '<p class="cp-note">Cette borne n\'est pas référencée sur Open Charge Map.</p>'; return; }
    el('cpList').innerHTML = (nbCom ? '' : '<p class="cp-note">Aucun avis laissé pour l\'instant.</p>') + pois.map(p => `
      <div class="ocm-poi"><div class="cp-prov">${esc(p.titre)}${p.statut ? ' · <span class="muted">' + esc(p.statut) + '</span>' : ''}</div>
        ${p.comments.slice(0, 15).map(c => `<div class="ocm-com${c.ok === false ? ' bad' : c.ok ? ' good' : ''}">
          <div class="ocm-meta">${c.ok === false ? '⛔' : c.ok ? '✅' : '💬'} ${esc(fmtDay(c.date))} · ${esc(c.qui)}${c.note ? ' · ' + '★'.repeat(Math.max(0, Math.min(5, c.note))) : ''}${c.etat ? ' · ' + esc(c.etat) : ''}</div>
          ${c.texte ? `<div>${esc(c.texte)}</div>` : ''}</div>`).join('')}
        ${p.url ? `<a class="ext-link" href="${p.url}" target="_blank" rel="noopener">🔗 Voir / ajouter un avis</a>` : ''}
      </div>`).join('');
  } catch (e) {
    const m = (e && e.message) || String(e);
    el('cpList').innerHTML = '<p class="cp-note">⚠️ ' + (/401|403/.test(m) ? 'Clé Open Charge Map refusée — vérifie-la dans ℹ️.' : 'Échec (' + esc(m) + ').') + '</p>';
  }
}
// Filtre supplémentaire de la recherche (compatibilité / portée).
function plusFilter(s) {
  if (vehicle.onlyCompat && !isCompatible(s)) return false;
  if (vehicle.onlyReach && inReach(s) === false) return false;
  return true;
}
function updatePlusChips() {
  const c = el('compatChip'), r = el('reachChip');
  if (c) {
    c.classList.toggle('on', !!vehicle.onlyCompat);
    c.textContent = (vehicle.onlyCompat ? '✅ ' : '') + '🚗 Compatible ' + (vehicle.nom || 'ma voiture');
  }
  if (r) {
    r.classList.toggle('on', !!vehicle.onlyReach);
    r.textContent = (vehicle.onlyReach ? '✅ ' : '') + '🔋 À portée de ma batterie';
  }
}

// ---------- 5. historique des recharges ----------
let recharges = lsGet(RECH_KEY, []);
function saveRecharges() {
  lsSet(RECH_KEY, recharges);
  publishRecharges();
}
function monthKey(d) { return String(d).slice(0, 7); }
function monthLabel(k) {
  const [y, m] = k.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' });
}
function monthStats(k) {
  const l = recharges.filter(r => monthKey(r.date) === k);
  const kwh = l.reduce((a, r) => a + (num(r.kwh) || 0), 0);
  const eur = l.reduce((a, r) => a + (num(r.prix) || 0), 0);
  return { n: l.length, kwh, eur, moy: kwh ? eur / kwh : 0 };
}
function rechargePlaces() {
  const fav = myStations.map(m => ({ id: m.id, nom: m.snap.nom + (m.snap.commune ? ' (' + m.snap.commune + ')' : '') }));
  return [{ id: '_home', nom: '🏠 Maison' }].concat(fav, [{ id: '_other', nom: 'Autre (saisir)' }]);
}
function fillRechargeForm() {
  const sel = el('rcPlace');
  if (!sel) return;
  const cur = sel.value;
  sel.innerHTML = rechargePlaces().map(p => `<option value="${esc(p.id)}">${esc(p.nom)}</option>`).join('');
  if (cur && [...sel.options].some(o => o.value === cur)) sel.value = cur;
  if (!el('rcDate').value) el('rcDate').value = new Date().toISOString().slice(0, 10);
  onPlaceChange();
}
function onPlaceChange() {
  el('rcOther').hidden = el('rcPlace').value !== '_other';
  suggestPrice();
}
// Prix total proposé à partir des kWh et du prix connu du lieu.
function suggestPrice() {
  const kwh = num(el('rcKwh').value);
  const id = el('rcPlace').value;
  let per = null;
  if (id === '_home') per = vehicle.prixMaison;
  else {
    const it = myStations.find(m => m.id === id);
    if (it) { const p = stationPrice(it.snap, it); if (p.kwh != null) per = p.kwh; else if (p.session != null) { el('rcPrix').placeholder = 'ex. ' + p.session.toFixed(2); return; } }
  }
  el('rcPrix').placeholder = (kwh && per != null) ? 'auto : ' + (kwh * per).toFixed(2) : 'Prix total (€)';
}
function addRecharge() {
  const id = el('rcPlace').value;
  const kwh = num(el('rcKwh').value);
  let prix = el('rcPrix').value.trim() === '' ? null : num(el('rcPrix').value);
  if (!kwh) { el('rcMsg').textContent = '⚠️ Indique les kWh rechargés.'; return; }
  if (prix == null) {
    const m = /auto : ([\d.]+)/.exec(el('rcPrix').placeholder);
    prix = m ? parseFloat(m[1]) : 0;
  }
  let lieu;
  if (id === '_home') lieu = 'Maison';
  else if (id === '_other') lieu = el('rcOther').value.trim() || 'Autre';
  else { const it = myStations.find(m => m.id === id); lieu = it ? it.snap.nom : 'Borne'; }
  recharges.push({
    id: Date.now().toString(36), date: el('rcDate').value || new Date().toISOString().slice(0, 10),
    lieu, place: id, kwh: Math.round(kwh * 100) / 100, prix: Math.round(prix * 100) / 100,
    note: el('rcNote').value.trim(),
  });
  recharges.sort((a, b) => b.date.localeCompare(a.date));
  saveRecharges();
  el('rcKwh').value = ''; el('rcPrix').value = ''; el('rcNote').value = '';
  el('rcMsg').textContent = '✅ Recharge ajoutée.';
  setTimeout(() => { el('rcMsg').textContent = ''; }, 2500);
  renderRecharges();
}
function delRecharge(id) {
  if (!confirm('Supprimer cette recharge ?')) return;
  recharges = recharges.filter(r => r.id !== id);
  saveRecharges();
  renderRecharges();
}
function renderRecharges() {
  const box = el('rcList');
  if (!box) return;
  fillRechargeForm();
  if (!recharges.length) { box.innerHTML = '<p class="empty">Aucune recharge enregistrée.</p>'; el('rcSummary').innerHTML = ''; return; }
  const months = [...new Set(recharges.map(r => monthKey(r.date)))].sort().reverse();
  const cur = monthStats(new Date().toISOString().slice(0, 7));
  const year = String(new Date().getFullYear());
  const yl = recharges.filter(r => r.date.startsWith(year));
  const yEur = yl.reduce((a, r) => a + num(r.prix), 0), yKwh = yl.reduce((a, r) => a + num(r.kwh), 0);
  el('rcSummary').innerHTML = `
    <div class="stat"><b>${fmtEur(cur.eur)}</b><span>ce mois</span></div>
    <div class="stat"><b>${Math.round(cur.kwh)} kWh</b><span>${cur.n} recharge${cur.n > 1 ? 's' : ''}</span></div>
    <div class="stat"><b>${cur.moy ? cur.moy.toFixed(3).replace('.', ',') : '—'}</b><span>€/kWh moyen</span></div>
    <div class="stat"><b>${fmtEur(yEur)}</b><span>${year} · ${Math.round(yKwh)} kWh</span></div>`;
  box.innerHTML = months.map(k => {
    const st = monthStats(k);
    const rows = recharges.filter(r => monthKey(r.date) === k).map(r => `
      <div class="rc-row">
        <div><div class="rc-lieu">${esc(r.lieu)}</div>
          <div class="rc-sub">${fmtDay(r.date)} · ${r.kwh} kWh${r.kwh ? ' · ' + (r.prix / r.kwh).toFixed(3).replace('.', ',') + ' €/kWh' : ''}${r.note ? ' · ' + esc(r.note) : ''}</div></div>
        <div class="rc-prix">${fmtEur(num(r.prix))}</div>
        <button class="rc-del" data-rcdel="${esc(r.id)}" title="Supprimer">🗑️</button>
      </div>`).join('');
    return `<div class="rc-month"><div class="rc-mhead"><span>${esc(monthLabel(k))}</span>
      <span>${fmtEur(st.eur)} · ${Math.round(st.kwh)} kWh · ${st.moy ? st.moy.toFixed(3).replace('.', ',') + ' €/kWh' : ''}</span></div>${rows}</div>`;
  }).join('');
  box.querySelectorAll('[data-rcdel]').forEach(b => b.onclick = () => delRecharge(b.dataset.rcdel));
}
// Publie les totaux dans HA : sensor.bornes_ve_recharges (état = € du mois en
// cours). État posé par l'API : il disparaît au redémarrage de HA et revient au
// prochain lancement de l'app.
let _pubTimer = null;
function publishRecharges() {
  if (!haReady()) return;
  clearTimeout(_pubTimer);
  _pubTimer = setTimeout(async () => {
    const now = new Date();
    const k = now.toISOString().slice(0, 7);
    const prev = new Date(now.getFullYear(), now.getMonth() - 1, 15).toISOString().slice(0, 7);
    const c = monthStats(k), p = monthStats(prev);
    const year = String(now.getFullYear());
    const yl = recharges.filter(r => r.date.startsWith(year));
    const last = recharges[0];
    try {
      await haReq('/api/states/sensor.bornes_ve_recharges', { method: 'POST', body: {
        state: c.eur.toFixed(2),
        attributes: {
          friendly_name: 'Recharges VE (mois en cours)', unit_of_measurement: '€', icon: 'mdi:ev-station',
          mois: k, kwh_mois: Math.round(c.kwh * 10) / 10, nb_mois: c.n,
          prix_moyen_kwh: Math.round(c.moy * 1000) / 1000,
          mois_precedent: prev, cout_mois_precedent: Math.round(p.eur * 100) / 100,
          kwh_mois_precedent: Math.round(p.kwh * 10) / 10, nb_mois_precedent: p.n,
          cout_annee: Math.round(yl.reduce((a, r) => a + num(r.prix), 0) * 100) / 100,
          kwh_annee: Math.round(yl.reduce((a, r) => a + num(r.kwh), 0)),
          derniere: last ? `${last.date} ${last.lieu} ${last.kwh} kWh ${last.prix} €` : '',
          source: 'app Bornes VE',
        },
      } });
    } catch (e) { /* hors ligne : republié au prochain lancement */ }
  }, 1500);
}

// ---------- 6. trajet ----------
let routeInfo = null;   // {coords:[[lat,lon]…], label, total} ; le km de chaque borne = s.routeKm (groupStations)
// Commune d'abord (sinon « Montauban » tombait sur une rue de Guadeloupe), puis adresse.
async function geocodeAny(q) {
  const base = 'https://api-adresse.data.gouv.fr/search/?limit=1&q=' + encodeURIComponent(q);
  for (const u of [base + '&type=municipality', base]) {
    const r = await fetch(u);
    if (!r.ok) throw new Error('géocodage HTTP ' + r.status);
    const f = ((await r.json()).features || [])[0];
    if (f && f.properties.score >= 0.4) return { lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0], label: f.properties.label };
  }
  throw new Error('lieu introuvable : « ' + q + ' »');
}
async function osrmRoute(a, b) {
  const u = `https://router.project-osrm.org/route/v1/driving/${a.lon},${a.lat};${b.lon},${b.lat}?overview=full&geometries=geojson`;
  const r = await fetch(u);
  if (!r.ok) throw new Error('itinéraire HTTP ' + r.status);
  const j = await r.json();
  if (j.code !== 'Ok' || !j.routes || !j.routes[0]) throw new Error('itinéraire introuvable');
  return { coords: j.routes[0].geometry.coordinates.map(c => [c[1], c[0]]), km: j.routes[0].distance / 1000 };
}
// Cumul kilométrique le long de la polyligne.
function cumulative(coords) {
  const cum = [0];
  for (let i = 1; i < coords.length; i++)
    cum.push(cum[i - 1] + distKm(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]));
  return cum;
}
// Point le plus proche de la route : {d: écart km, km: position le long du trajet}.
function projectOnRoute(lat, lon, coords, cum) {
  const kx = 111 * Math.cos(lat * Math.PI / 180), ky = 111;
  let best = { d: 1e9, km: 0 };
  for (let i = 1; i < coords.length; i++) {
    const ax = (coords[i - 1][1] - lon) * kx, ay = (coords[i - 1][0] - lat) * ky;
    const bx = (coords[i][1] - lon) * kx, by = (coords[i][0] - lat) * ky;
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    let t = L2 ? -(ax * dx + ay * dy) / L2 : 0;
    t = Math.max(0, Math.min(1, t));
    const px = ax + t * dx, py = ay + t * dy, d = Math.sqrt(px * px + py * py);
    if (d < best.d) best = { d, km: cum[i - 1] + t * (cum[i] - cum[i - 1]) };
  }
  return best;
}
// Points d'échantillonnage tous les ~stepKm le long de la route.
function samplePoints(coords, cum, stepKm) {
  const pts = [];
  let next = 0, i = 1;
  const total = cum[cum.length - 1];
  while (next <= total && i < coords.length) {
    while (i < coords.length - 1 && cum[i] < next) i++;
    const seg = cum[i] - cum[i - 1] || 1, t = Math.max(0, Math.min(1, (next - cum[i - 1]) / seg));
    pts.push([coords[i - 1][0] + t * (coords[i][0] - coords[i - 1][0]), coords[i - 1][1] + t * (coords[i][1] - coords[i - 1][1])]);
    next += stepKm;
  }
  pts.push(coords[coords.length - 1]);
  return pts;
}
async function pool(items, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}
async function searchRoute() {
  const fromQ = el('rtFrom').value.trim(), toQ = el('rtTo').value.trim();
  const corridor = num(el('rtCorridor').value) || 3;
  const minPow = num(el('rtPower').value) || 50;
  if (!toQ) { el('searchStatus').textContent = 'Indique une destination.'; return; }
  el('searchList').innerHTML = '';
  el('searchStatus').innerHTML = '<span class="spin">⏳</span> Calcul de l\'itinéraire…';
  const cacheKey = 'rt:' + fromQ.toLowerCase() + '>' + toQ.toLowerCase() + ':' + corridor + ':' + minPow;
  try {
    let from;
    if (fromQ) from = await geocodeAny(fromQ);
    else if (userPos) from = { lat: userPos.lat, lon: userPos.lon, label: 'ma position' };
    else if (car && car.lat != null) from = { lat: car.lat, lon: car.lon, label: 'la voiture' };
    else from = await getPosition().then(p => (userPos = p, { lat: p.lat, lon: p.lon, label: 'ma position' }));
    const to = await geocodeAny(toQ);
    const rt = await osrmRoute(from, to);
    const cum = cumulative(rt.coords);
    const pts = samplePoints(rt.coords, cum, Math.max(4, corridor * 2.5));
    el('searchStatus').innerHTML = `<span class="spin">⏳</span> ${Math.round(rt.km)} km — recherche des bornes ≥ ${minPow} kW le long du trajet (${pts.length} zones)…`;
    const errs = [];
    const lists = await pool(pts, 4, p => {
      const dLat = corridor / 111, dLon = corridor / (111 * Math.cos(p[0] * Math.PI / 180));
      const q = 'puissance_nominale__greater=' + (minPow - 0.1) +
        '&consolidated_latitude__greater=' + (p[0] - dLat) + '&consolidated_latitude__less=' + (p[0] + dLat) +
        '&consolidated_longitude__greater=' + (p[1] - dLon) + '&consolidated_longitude__less=' + (p[1] + dLon);
      return soft(fetchRows(q, 2), errs);
    });
    let rows = lists.reduce((a, l) => mergeRows(a, l), []);
    failIfAllFailed(rows, errs);
    rows = rows.filter(r => {
      const pr = projectOnRoute(num(r.consolidated_latitude), num(r.consolidated_longitude), rt.coords, cum);
      r.__routeKm = pr.km;
      return pr.d <= corridor;
    });
    searchRaw = rows;
    routeInfo = { coords: rt.coords, label: `${from.label} → ${to.label}`, total: rt.km };
    cachePut(cacheKey, rows, routeInfo);
    geoSort = false;
    el('geoBtn').classList.remove('active');
    renderSearch();
    el('rtMapBtn').hidden = false;
  } catch (e) {
    const c = cacheGet(cacheKey);
    if (c && c.route) {
      searchRaw = c.rows;
      routeInfo = { coords: c.route.coords, label: c.route.label, total: c.route.total };
      renderSearch();
      offlineNote(c.t);
    } else {
      el('searchStatus').textContent = '⚠️ ' + (e.message || e);
    }
  }
}
function routeStatusPrefix() {
  if (!routeInfo) return '';
  const r = carRangeKm();
  const reach = r != null ? ` · ta batterie ≈ ${Math.round(r)} km` : '';
  return `🛣️ ${routeInfo.label} (${Math.round(routeInfo.total)} km${reach}) · `;
}
function clearRoute() { routeInfo = null; if (el('rtMapBtn')) el('rtMapBtn').hidden = true; }
// Couche carte : trajet + bornes trouvées (affichée dans l'onglet Carte).
let routeLayer = null;
function drawRouteOnMap() {
  if (!map) return [];
  if (routeLayer) { routeLayer.remove(); routeLayer = null; }
  if (!routeInfo) return [];
  routeLayer = L.layerGroup().addTo(map);
  L.polyline(routeInfo.coords, { color: '#38bdf8', weight: 4, opacity: 0.8 }).addTo(routeLayer);
  const sts = (currentStations || []).filter(s => s.routeKm != null && plusFilter(s) && (showOthers || isPriorityOp(s)));
  sts.forEach(s => {
    L.circleMarker([num(s.lat), num(s.lon)], { radius: 7, color: '#22c55e', fillColor: '#22c55e', fillOpacity: 0.85 })
      .addTo(routeLayer)
      .bindPopup(`<b>${esc(s.nom)}</b><div class="p-op">⚡ ${esc(s.operateur)} · ${s.puissance} kW · km ${Math.round(s.routeKm)}</div>
        <a href="https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lon}" target="_blank" rel="noopener">🧭 Y aller</a>`);
  });
  return routeInfo.coords;
}

// ---------- 7. cache hors ligne ----------
const ROW_FIELDS = ['__id', 'nom_station', 'nom_operateur', 'nom_enseigne', 'nom_amenageur', 'adresse_station',
  'consolidated_commune', 'consolidated_latitude', 'consolidated_longitude', 'puissance_nominale',
  'prise_type_2', 'prise_type_combo_ccs', 'prise_type_chademo', 'prise_type_ef', 'prise_type_autre',
  'gratuit', 'paiement_cb', 'tarification', 'horaires', 'date_maj', 'id_station_itinerance', 'id_pdc_itinerance', '__routeKm'];
function slimRow(r) {
  const o = {};
  ROW_FIELDS.forEach(k => { if (r[k] != null && r[k] !== '' && r[k] !== false) o[k] = r[k]; });
  return o;
}
function cachePut(key, rows, route) {
  const c = lsGet(CACHE_KEY, {});
  c[key] = { t: Date.now(), rows: rows.map(slimRow),
    route: route ? { coords: route.coords.filter((_, i, a) => i % 3 === 0 || i === a.length - 1), label: route.label, total: route.total } : null };
  // 6 recherches max, les plus récentes ; on retire les plus vieilles si le stockage est plein.
  let keys = Object.keys(c).sort((a, b) => c[b].t - c[a].t);
  keys.slice(6).forEach(k => delete c[k]);
  keys = keys.slice(0, 6);
  while (!lsSet(CACHE_KEY, c) && keys.length > 1) delete c[keys.pop()];
}
function cacheGet(key) { return lsGet(CACHE_KEY, {})[key] || null; }
// Recherche « autour » : n'importe quelle zone en cache dont le centre est proche.
function cacheNearest(lat, lon, radius) {
  const c = lsGet(CACHE_KEY, {});
  let best = null;
  Object.entries(c).forEach(([k, v]) => {
    const m = /^geo:([-\d.]+),([-\d.]+):/.exec(k);
    if (!m) return;
    const d = distKm(lat, lon, parseFloat(m[1]), parseFloat(m[2]));
    if (d != null && d <= Math.max(3, radius) && (!best || v.t > best.t)) best = v;
  });
  return best;
}
function offlineNote(t) {
  const d = new Date(t);
  el('searchStatus').innerHTML = `📴 Hors ligne — résultats enregistrés le ${d.toLocaleDateString('fr-FR')} à ${d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}. ` + el('searchStatus').innerHTML;
}

// ---------- formulaire véhicule (onglet Infos) ----------
const VEH_FIELDS = ['nom', 'capKwh', 'dcMax', 'acMax', 'prixDefaut', 'prixMaison'];
function fillVehicleForm() {
  VEH_FIELDS.forEach(f => { const e = el('veh_' + f); if (e) e.value = vehicle[f]; });
  document.querySelectorAll('.veh-plug').forEach(cb => { cb.checked = vehicle.plugs.includes(cb.value); });
}
function saveVehicleForm() {
  VEH_FIELDS.forEach(f => {
    const e = el('veh_' + f);
    if (!e) return;
    vehicle[f] = f === 'nom' ? (e.value.trim() || VEH_DEFAULT.nom) : (num(e.value) || VEH_DEFAULT[f]);
  });
  const plugs = [...document.querySelectorAll('.veh-plug')].filter(cb => cb.checked).map(cb => cb.value);
  vehicle.plugs = plugs.length ? plugs : VEH_DEFAULT.plugs.slice();
  saveVehicle();
  updatePlusChips();
  el('vehMsg').textContent = ' ✅ enregistré';
  setTimeout(() => { el('vehMsg').textContent = ''; }, 2500);
  if (searchRaw.length) renderResults();
  renderMine();
}

// ---------- init ----------
function initPlus() {
  showOthers = !!lsGet(SHOW_OTHERS_KEY, false);
  if (typeof updateToggleOthersBtn === 'function') updateToggleOthersBtn();
  fillVehicleForm();
  updatePlusChips();
  renderCarBar();
  el('vehSave').onclick = saveVehicleForm;
  el('carLoadBtn').onclick = () => loadCar(false);
  el('carAroundBtn').onclick = searchAroundCar;
  el('carRefreshBtn').onclick = () => loadCar(false);
  el('compatChip').onclick = () => { vehicle.onlyCompat = !vehicle.onlyCompat; saveVehicle(); updatePlusChips(); renderResults(); };
  el('reachChip').onclick = () => { vehicle.onlyReach = !vehicle.onlyReach; saveVehicle(); updatePlusChips(); renderResults(); };
  el('rtBtn').onclick = searchRoute;
  el('rtTo').addEventListener('keydown', e => { if (e.key === 'Enter') searchRoute(); });
  el('rtMapBtn').onclick = () => document.querySelector('.tab[data-tab="map"]').click();
  el('ocmKeyInput').value = ocmKey();
  el('ocmSaveBtn').onclick = () => {
    try { localStorage.setItem('ocmKey', el('ocmKeyInput').value.trim()); } catch (e) {}
    el('ocmSaveState').textContent = ' ✅ enregistré';
    renderMine(); if (searchRaw.length) renderResults();
  };
  el('rcAdd').onclick = addRecharge;
  el('rcPlace').onchange = onPlaceChange;
  el('rcKwh').oninput = suggestPrice;
  renderRecharges();
  // Relevé voiture + publication des totaux au lancement (silencieux si HA absent).
  if (haReady()) { loadCar(true); publishRecharges(); }
  initPlus135();
}

// =============================================================================
// v1.35 — recharge détectée / proximité d'une borne / superchargeurs libres
// =============================================================================
const SEEN_KEY = 'bornesRechargeVue';      // dernière session HA déjà traitée
const NEAR_KEY = 'bornesProchePropose';    // {placeId: 'AAAA-MM-JJ'} propositions déjà faites

// Lieu le plus proche d'un point : favori à < 300 m, sinon borne de la base
// officielle à < 300 m, sinon rien.
async function placeNear(lat, lon) {
  let best = null;
  myStations.forEach(m => {
    const d = distKm(lat, lon, num(m.snap.lat), num(m.snap.lon));
    if (d != null && d <= 0.3 && (!best || d < best.d)) best = { d, id: m.id, nom: m.snap.nom };
  });
  if (best) return best;
  try {
    const rows = await fetchByBBox(lat, lon, 0.3);
    groupStations(rows).forEach(s => {
      const d = distKm(lat, lon, num(s.lat), num(s.lon));
      if (d != null && (!best || d < best.d)) best = { d, id: null, nom: s.nom, station: s };
    });
  } catch (e) { /* hors ligne : lieu à saisir */ }
  return best;
}
function showBanner(html) {
  const b = el('plusBanner');
  b.innerHTML = html;
  b.hidden = false;
}
function hideBanner() { el('plusBanner').hidden = true; el('plusBanner').innerHTML = ''; }
// Ouvre l'onglet Recharges avec le formulaire pré-rempli.
function prefillRecharge(p) {
  document.querySelector('.tab[data-tab="charges"]').click();
  fillRechargeForm();
  el('rcDate').value = p.date || new Date().toISOString().slice(0, 10);
  el('rcPlace').value = p.place || '_other';
  onPlaceChange();
  if (p.place === '_other') el('rcOther').value = p.nom || '';
  if (p.kwh) el('rcKwh').value = p.kwh;
  if (p.note) el('rcNote').value = p.note;
  el('rcPrix').value = '';
  suggestPrice();
  _pendingSession = p.session || null;
  el('rcKwh').focus();
}
let _pendingSession = null;   // id de session HA en cours d'enregistrement

// 1) Session de charge terminée détectée par HA (sensor.tesla_derniere_recharge).
async function checkDetectedCharge() {
  if (!haReady()) return;
  let st;
  try { st = await haState('sensor.tesla_derniere_recharge'); } catch (e) { return; }
  if (!st || !st.state || ['unknown', 'unavailable'].includes(st.state)) return;
  const a = st.attributes || {};
  if (a.en_cours || num(a.kwh) < 1) return;
  if (lsGet(SEEN_KEY, '') === st.state) return;
  if (recharges.some(r => r.session === st.state)) { lsSet(SEEN_KEY, st.state); return; }
  const date = String(st.state).slice(0, 10);
  let place = '_other', nom = '';
  if (a.maison) { place = '_home'; nom = 'Maison'; }
  else if (isFinite(a.latitude)) {
    const p = await placeNear(a.latitude, a.longitude);
    if (p && p.id) { place = p.id; nom = p.nom; } else if (p) nom = p.nom;
  }
  const kwh = Math.round(num(a.kwh) * 10) / 10;
  _detected = { session: st.state, date, place, nom, kwh };
  showBanner(`<div class="pb-txt">⚡ <b>Recharge détectée</b> : ${String(kwh).replace('.', ',')} kWh le ${fmtDay(st.state)}${nom ? ' — ' + esc(nom) : ''}</div>
    <div class="pb-btns"><button class="primary" id="pbAdd">Enregistrer</button>
    <button class="ghost" id="pbSkip">Ignorer</button></div>`);
  el('pbAdd').onclick = () => { hideBanner(); prefillRecharge(_detected); };
  el('pbSkip').onclick = () => { lsSet(SEEN_KEY, _detected.session); hideBanner(); };
}
let _detected = null;

// 2) App ouverte à moins de 150 m d'un favori : proposer d'enregistrer (1 fois/jour/borne).
function checkNearFavorite() {
  if (!userPos || !el('plusBanner').hidden) return;
  const today = new Date().toISOString().slice(0, 10);
  const done = lsGet(NEAR_KEY, {});
  let best = null;
  myStations.forEach(m => {
    const d = distKm(userPos.lat, userPos.lon, num(m.snap.lat), num(m.snap.lon));
    if (d != null && d <= 0.15 && done[m.id] !== today && (!best || d < best.d)) best = { d, m };
  });
  if (!best) return;
  const m = best.m;
  showBanner(`<div class="pb-txt">📍 Tu es à <b>${esc(m.snap.nom)}</b>. Enregistrer une recharge ici ?</div>
    <div class="pb-btns"><button class="primary" id="pbAdd">Oui</button><button class="ghost" id="pbSkip">Non</button></div>`);
  const mark = () => { done[m.id] = today; lsSet(NEAR_KEY, done); hideBanner(); };
  el('pbAdd').onclick = () => { mark(); prefillRecharge({ place: m.id }); };
  el('pbSkip').onclick = mark;
}
// Position relue sans demander la permission (au retour dans l'app).
async function refreshPositionSilently() {
  const prev = userPos;
  userPos = null;
  await ensurePosition();
  if (!userPos) userPos = prev;
  checkNearFavorite();
}

// 3) Superchargeurs proches de la voiture, places libres (script HA).
let superSites = lsGet('bornesSuperchargeurs', null);   // {t, sites}
async function loadSuperchargers(wake) {
  el('cpTitle').textContent = '⚡ Superchargeurs proches de la voiture';
  el('cpSub').textContent = 'Places libres en temps réel (API Tesla, via Home Assistant).';
  el('cpList').innerHTML = `<p class="cp-note">⏳ ${wake ? 'Réveil de la voiture puis interrogation…' : 'Interrogation de Tesla…'}</p>`;
  el('cpModal').hidden = false;
  let res;
  try {
    const r = await haReq('/api/services/script/tesla_superchargeurs?return_response', { method: 'POST', body: { reveiller: !!wake } });
    res = r && r.service_response;
  } catch (e) {
    el('cpList').innerHTML = '<p class="cp-note">⚠️ Home Assistant injoignable (' + esc(e.message || e) + ').</p>';
    return;
  }
  if (!res || !res.ok) {
    const err = (res && res.erreur) || 'réponse vide';
    if (err === 'endormie' && !wake) {
      el('cpList').innerHTML = `<p class="cp-note">💤 La voiture dort : Tesla ne répond pas.</p>
        <button class="primary" id="superWake">Réveiller la voiture et réessayer</button>`;
      el('superWake').onclick = () => loadSuperchargers(true);
      return;
    }
    const hint = err === 'script' ? 'Le script HA n\'est pas encore actif (redémarrage de Home Assistant nécessaire).'
      : err === 'jeton' ? 'Jeton Tesla expiré : rouvre l\'appli Tesla ou attends la prochaine relève, puis réessaie.' : esc(err);
    el('cpList').innerHTML = '<p class="cp-note">⚠️ ' + hint + '</p>';
    return;
  }
  superSites = { t: Date.now(), sites: res.sites || [] };
  lsSet('bornesSuperchargeurs', superSites);
  if (!superSites.sites.length) { el('cpList').innerHTML = '<p class="cp-note">Aucun superchargeur autour de la voiture.</p>'; return; }
  el('cpList').innerHTML = `<div id="sucTop">${sucTop5(superSites.sites)}</div>` + superSites.sites.slice(0, 12).map(s => {
    const free = s.libres, tot = s.total;
    const cls = s.ferme ? 'bad' : free == null ? '' : free === 0 ? 'bad' : free <= 2 ? 'mid' : 'good';
    return `<div class="cp-row"><div><div class="cp-prov">${esc(s.nom)}</div>
      <div class="cp-tar">${s.km} km · <a href="https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lon}" target="_blank" rel="noopener">🧭 Y aller</a> · ${sucLink(s.nom, s.lat, s.lon)}</div></div>
      <div class="sc-free ${cls}">${s.ferme ? 'fermé' : (free != null ? free + '/' + tot : '?')}</div></div>`;
  }).join('');
  if (searchRaw.length) renderResults();
}
// Prix des Superchargeurs. suc-tracker.eu (site indépendant) est affiché tel quel dans la fiche :
// ses données sont chiffrées, l'appli ne les lit pas. On y lit le prix, on le saisit à côté, et le
// top 5 se calcule sur ces prix mémorisés (et sur « mon prix » des favoris).
let sucPrix = lsGet('bornesSucPrix', []);   // [{nom, lat, lon, prix, t}]
function sucNom(nom) {
  return String(nom || '').replace(/supercharge(u)?r|tesla/ig, '').replace(/^[\s,\-–:]+|[\s,\-–:]+$/g, '').replace(/\s+/g, ' ').trim();
}
function sucLink(nom, lat, lon) {
  return `<a class="ext-link suc-link" href="https://suc-tracker.eu/" target="_blank" rel="noopener" data-nom="${esc(sucNom(nom))}" data-lat="${num(lat)}" data-lon="${num(lon)}">💶 Prix (SuC Tracker)</a>`;
}
function sucPrixConnu(lat, lon) {
  const p = sucPrix.find(x => distKm(num(lat), num(lon), x.lat, x.lon) <= 0.4);
  if (p) return p;
  const f = myStations.find(x => {
    const n = x.snap || x;
    return x.price && x.price.type === 'kwh' && x.price.value > 0 && n.lat && distKm(num(lat), num(lon), num(n.lat), num(n.lon)) <= 0.4;
  });
  return f ? { prix: f.price.value, t: null } : null;
}
function sucTop5(sites) {
  const l = sites.filter(s => !s.ferme).map(s => ({ s, p: sucPrixConnu(s.lat, s.lon) })).filter(x => x.p)
    .sort((a, b) => a.p.prix - b.p.prix || a.s.km - b.s.km).slice(0, 5);
  if (!l.length) return '<p class="cp-note">🏆 Top 5 des moins chers : ouvre « Prix » sur un Superchargeur et note le prix affiché, le classement se remplit.</p>';
  return `<div class="suc-top"><b>🏆 Moins chers à proximité</b><ol>${l.map(({ s, p }) =>
    `<li>${esc(sucNom(s.nom))} · <b>${p.prix.toFixed(2).replace('.', ',')} €/kWh</b> · ${s.km} km${p.t ? ' · relevé le ' + new Date(p.t).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' }) : ''}</li>`).join('')}</ol></div>`;
}
function sucFiche(a) {
  const zone = a.closest('.ext-links, .cp-row');
  if (!zone) return false;
  const deja = zone.nextElementSibling;
  if (deja && deja.classList.contains('suc-fiche')) { deja.remove(); return true; }
  document.querySelectorAll('.suc-fiche').forEach(x => x.remove());   // une seule carte chargée à la fois
  const nom = a.dataset.nom, lat = num(a.dataset.lat), lon = num(a.dataset.lon), connu = sucPrixConnu(lat, lon);
  const d = document.createElement('div');
  d.className = 'suc-fiche';
  d.innerHTML = `<p class="suc-aide">Cherche « ${esc(nom)} » dans la carte, puis note le prix :</p>
    <form class="suc-form"><input type="text" inputmode="decimal" aria-label="Prix en euros par kWh" placeholder="0,39" value="${connu ? String(connu.prix).replace('.', ',') : ''}"><span>€/kWh</span><button type="submit" class="primary">Enregistrer</button></form>
    <iframe title="Prix sur SuC Tracker" src="https://suc-tracker.eu/" allow="geolocation" referrerpolicy="no-referrer"></iframe>`;
  zone.after(d);
  zone.scrollIntoView({ block: 'start', behavior: 'smooth' });
  d.querySelector('form').onsubmit = e => {
    e.preventDefault();
    const v = num(d.querySelector('input').value), aide = d.querySelector('.suc-aide');
    if (!(v > 0 && v < 3) || !lat) { aide.textContent = 'Prix invalide : saisis par exemple 0,39'; return; }
    sucPrix = sucPrix.filter(x => distKm(lat, lon, x.lat, x.lon) > 0.4).concat({ nom, lat, lon, prix: v, t: Date.now() });
    lsSet('bornesSucPrix', sucPrix);
    aide.textContent = `✅ ${String(v).replace('.', ',')} €/kWh enregistré pour ${nom}`;
    const top = el('sucTop');
    if (top && superSites) top.innerHTML = sucTop5(superSites.sites);
  };
  if (navigator.clipboard) navigator.clipboard.writeText(nom).then(
    () => { d.querySelector('.suc-aide').textContent = `« ${nom} » copié : colle-le dans la recherche, puis note le prix :`; }, () => {});
  return true;
}
document.addEventListener('click', e => {
  const a = e.target.closest && e.target.closest('.suc-link');
  if (a && navigator.onLine && sucFiche(a)) { e.preventDefault(); e.stopPropagation(); }
}, true);
// Badge « places libres » sur les cartes Tesla (résultat de moins de 15 min).
function superBadge(s) {
  if (!superSites || Date.now() - superSites.t > 15 * 60000) return '';
  const ops = (s.operateurs && s.operateurs.length ? s.operateurs : [s.operateur]).concat([s.nom]);
  if (!ops.some(o => /tesla/i.test(o || ''))) return '';
  const hit = superSites.sites.find(x => distKm(num(s.lat), num(s.lon), x.lat, x.lon) <= 0.4);
  if (!hit || hit.libres == null) return '';
  const cls = hit.ferme || hit.libres === 0 ? 'bad' : hit.libres <= 2 ? 'mid' : 'good';
  return `<span class="sc-free ${cls}">${hit.ferme ? 'fermé' : '🟢 ' + hit.libres + '/' + hit.total + ' libres'}</span>`;
}

function initPlus135() {
  el('superBtn').onclick = () => loadSuperchargers(false);
  // Enregistrer une session détectée = la marquer traitée.
  const add = el('rcAdd').onclick;
  el('rcAdd').onclick = () => {
    const n = recharges.length;
    add();
    if (recharges.length > n && _pendingSession) {
      const r = recharges.find(x => !x.session && x.id === recharges.reduce((a, b) => (a.id > b.id ? a : b)).id);
      if (r) { r.session = _pendingSession; saveRecharges(); }
      lsSet(SEEN_KEY, _pendingSession);
      _pendingSession = null;
    }
  };
  checkDetectedCharge();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    checkDetectedCharge().then(refreshPositionSilently);
  });
}
