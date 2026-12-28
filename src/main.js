// 松江微公交 桌面挂件 —— 前端逻辑
// 所有网络请求都通过 Rust 命令 query_api 完成（见 src-tauri/src/lib.rs）

const { invoke } = window.__TAURI__.core;

const $ = (id) => document.getElementById(id);
const appEl = $("app");
const REFRESH_SEC = 5; // 到站预报自动刷新间隔（秒）

const state = {
  line: "松江26路",
  updown: "0",
  linecode: null,
  stations: [],
  levelid: null,
  term: { "0": "", "1": "" }, // 两个方向的终点站名
  dirTo: "", // 当前方向的终点站（用于底部面包屑）
  station: "", // 当前选中站点（用于底部面包屑）
  timer: null,
  countdown: REFRESH_SEC,
};

/* ---------- 与后端通信 ---------- */
const api = (name, param) => invoke("query_api", { name, param });

/* ---------- 方向切换 ---------- */
function setDir(v) {
  state.updown = v;
  $("up").classList.toggle("on", v === "0");
  $("down").classList.toggle("on", v === "1");
}
// 点「开往 终点站」按钮 = 立即重新查询该方向站点
$("up").onclick = () => loadLine(state.line, "0");
$("down").onclick = () => loadLine(state.line, "1");

// 从接口响应里取终点站名（站点列表最后一个）
function termName(resp) {
  if (resp && resp.result && resp.result.code === "1") {
    const s = (resp.result.data && resp.result.data.lstStation) || [];
    if (s.length) return s[s.length - 1].LevelName;
  }
  return "";
}

// 用终点站给两个方向按钮命名，方便判断该坐哪边
function setDirLabels(t0, t1) {
  $("up").textContent = t0 ? "开往 " + t0 : "上行";
  $("down").textContent = t1 ? "开往 " + t1 : "下行";
}

/* ---------- 底部面包屑（仅展示当前定位） ---------- */
function renderCrumb() {
  const parts = [state.line || ""];
  parts.push(state.dirTo ? "开往 " + state.dirTo : state.updown === "1" ? "下行" : "上行");
  if (state.station) parts.push(state.station);
  $("crumb").textContent = parts.filter(Boolean).join("  ·  ");
}

/* ---------- 视图切换 ---------- */
function showView(which) {
  $("viewLine").classList.toggle("show", which === "line");
  $("viewPro").classList.toggle("show", which === "pro");
}

/* ---------- 查询线路 ---------- */
async function loadLine(line, updown) {
  state.line = line;
  setDir(updown);
  $("line").value = line;
  updateFavBtn();
  stopAuto();
  showView("line");
  state.station = "";
  $("path").textContent = "加载中…";
  $("times").textContent = "";
  $("stations").innerHTML = "";
  renderCrumb();
  try {
    // 同时取两个方向：一是渲染当前方向，二是用两个方向的终点站标注按钮
    const [r0, r1] = await Promise.all([
      api("RoadlineStation.ashx", { roadline: line, updown: "0", crdtype: "baidu" }),
      api("RoadlineStation.ashx", { roadline: line, updown: "1", crdtype: "baidu" }),
    ]);
    state.term = { "0": termName(r0), "1": termName(r1) };
    setDirLabels(state.term["0"], state.term["1"]);
    const r = updown === "0" ? r0 : r1;
    if (!r.result || r.result.code !== "1") {
      state.dirTo = "";
      $("path").textContent = "未找到线路「" + line + "」";
      renderCrumb();
      return;
    }
    const d = r.result.data;
    state.linecode = d.LineCode;
    state.stations = d.lstStation || [];
    state.dirTo = termName(r); // 底部面包屑用当前方向的终点站
    renderLine(d);
    renderCrumb();
    // 记住本次成功查询，下次启动时自动恢复
    localStorage.setItem(LAST_LINE_KEY, line);
    localStorage.setItem(LAST_DIR_KEY, updown);
    updateFavBtn();
  } catch (e) {
    $("path").textContent = "请求失败：" + e;
    renderCrumb();
  }
}

function renderLine(d) {
  const s = d.lstStation || [];
  const first = s[0] ? s[0].LevelName : "";
  const last = s.length ? s[s.length - 1].LevelName : "";
  $("path").textContent = first + " → " + last;
  $("times").textContent = "首 " + (d.StartTime || "--") + " · 末 " + (d.EndTime || "--");
  const box = $("stations");
  box.innerHTML = "";
  s.forEach((st) => {
    const b = document.createElement("button");
    b.textContent = st.LevelName;
    b.onclick = () => selectStation(st);
    box.appendChild(b);
  });
}

/* ---------- 选中站点 -> 拉取预报 ---------- */
function selectStation(st) {
  state.levelid = st.LevelId;
  state.station = st.LevelName;
  $("proName").textContent = st.LevelName;
  renderCrumb();
  showView("pro");
  fetchPrediction();
  startAuto();
}

async function fetchPrediction() {
  if (state.levelid == null) return;
  try {
    const r = await api("PredictionPlan.ashx", {
      linecode: state.linecode,
      updown: state.updown,
      levelid: state.levelid,
      crdtype: "baidu",
    });
    if (!r.result || r.result.code !== "1") {
      $("buses").innerHTML = '<div class="empty">暂无预报数据</div>';
      return;
    }
    renderBuses(r.result.data || []);
  } catch (e) {
    $("buses").innerHTML = '<div class="empty">请求失败：' + e + "</div>";
  }
}

// 统一计算到站文案：Type=1 表示计划发车；否则 Time 为剩余秒数
function etaOf(it) {
  if (it.Type === "1") {
    return { text: "计划 " + (it.PlanTime || "--"), soon: false, plan: true };
  }
  const m = Math.round((it.Time || 0) / 60);
  return { text: m <= 0 ? "即将到站" : m + " 分钟", soon: m <= 3, plan: false };
}

function renderBuses(list) {
  const box = $("buses");
  const items = list.filter((x) => x);
  box.innerHTML = "";
  if (!items.length) {
    box.innerHTML = '<div class="empty">该站暂无车辆预报</div>';
    return;
  }
  items.forEach((it) => {
    const e = etaOf(it);
    let note = "";
    if (e.plan) {
      note = "计划发车";
    } else {
      if (it.LevelId) note += "还有 " + it.LevelId + " 站";
      if (it.Distance) note += (note ? " · " : "") + it.Distance + " 米";
    }
    const div = document.createElement("div");
    div.className = "bus";
    div.innerHTML =
      '<span class="plate">' + (it.VehicleId || "车辆") + "</span>" +
      '<span class="eta' + (e.soon ? " soon" : "") + (e.plan ? " plan" : "") + '">' + e.text + "</span>" +
      '<span class="note">' + note + "</span>";
    box.appendChild(div);
  });
  state.countdown = REFRESH_SEC;
  tick();
}

function tick() {
  $("proRefresh").textContent = "自动刷新 " + state.countdown + "s";
}

function startAuto() {
  stopAuto();
  state.countdown = REFRESH_SEC;
  tick();
  state.timer = setInterval(() => {
    state.countdown -= 1;
    if (state.countdown <= 0) fetchPrediction();
    else tick();
  }, 1000);
}
function stopAuto() {
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }
}

/* ---------- 底板透明度（记忆于 localStorage） ---------- */
// 只调底板背景的不透明度：底板做磨砂玻璃（acrylic）效果，
// 文字/查询框/结果都落在白衬底上，保持不透明可读
const OPA_KEY = "sjjgj_opacity";
function applyOpa(v) {
  appEl.style.setProperty("--alpha", (v / 100).toFixed(2));
}
let opa = parseInt(localStorage.getItem(OPA_KEY) || "75", 10);
if (isNaN(opa)) opa = 75;
opa = Math.min(100, Math.max(30, opa));
$("opaRange").value = String(opa);
$("opaVal").textContent = opa + "%";
applyOpa(opa);

$("opa").onclick = (e) => {
  e.stopPropagation();
  $("opaPanel").classList.toggle("show");
};
$("opaPanel").onclick = (e) => e.stopPropagation();
$("opaRange").oninput = (e) => {
  const v = parseInt(e.target.value, 10);
  localStorage.setItem(OPA_KEY, String(v));
  $("opaVal").textContent = v + "%";
  applyOpa(v);
};
document.addEventListener("click", () => $("opaPanel").classList.remove("show"));

/* ---------- 常用线路 & 上次查询（记忆于 localStorage） ---------- */
const FAV_KEY = "sjjgj_favorites"; // 常用线路
const LAST_LINE_KEY = "sjjgj_last_line"; // 上次查询的线路
const LAST_DIR_KEY = "sjjgj_last_dir"; // 上次查询的方向

function getFavs() {
  try {
    const a = JSON.parse(localStorage.getItem(FAV_KEY));
    return Array.isArray(a) ? a.filter((x) => typeof x === "string" && x) : [];
  } catch {
    return [];
  }
}
function setFavs(list) {
  localStorage.setItem(FAV_KEY, JSON.stringify(list));
  renderFavs();
  updateFavBtn();
}
function renderFavs() {
  const box = $("favs");
  box.innerHTML = "";
  getFavs().forEach((name) => {
    const b = document.createElement("button");
    b.textContent = name;
    b.title = "点击查询；右键移除";
    b.onclick = () => loadLine(name, "0");
    b.oncontextmenu = (e) => {
      e.preventDefault();
      setFavs(getFavs().filter((x) => x !== name));
    };
    box.appendChild(b);
  });
}
// 收藏按钮反映当前输入框里的线路
function updateFavBtn() {
  const cur = ($("line").value || "").trim();
  const on = getFavs().includes(cur);
  $("fav").classList.toggle("on", on);
  $("fav").textContent = on ? "★" : "☆";
}
$("fav").onclick = () => {
  const cur = ($("line").value || "").trim();
  if (!cur) return;
  const list = getFavs();
  setFavs(list.includes(cur) ? list.filter((x) => x !== cur) : [...list, cur]);
};
$("line").addEventListener("input", updateFavBtn);
renderFavs();
updateFavBtn();

/* ---------- 窗口控制：置顶 / 最小化 / 隐藏 ---------- */
$("close").onclick = () => invoke("hide_to_tray");
$("min").onclick = () => invoke("minimize_window");
$("back").onclick = () => {
  stopAuto();
  state.station = "";
  renderCrumb();
  showView("line");
};
$("pin").onclick = async () => {
  const on = await invoke("toggle_on_top");
  $("pin").classList.toggle("on", on);
};

$("go").onclick = () => loadLine($("line").value.trim() || "松江26路", state.updown);
$("line").addEventListener("keydown", (e) => {
  if (e.key === "Enter") $("go").click();
});

/* ---------- 窗口高度自适应内容 ---------- */
let lastH = 0;
function fitHeight() {
  const h = Math.ceil(appEl.getBoundingClientRect().height);
  if (h <= 0 || Math.abs(h - lastH) < 1) return;
  lastH = h;
  invoke("fit_size", { height: h }).catch(() => {});
}
new ResizeObserver(fitHeight).observe(appEl);
window.addEventListener("load", fitHeight);

/* ---------- 启动 ---------- */
$("pin").classList.add("on"); // 与配置里的默认置顶保持一致
// 恢复上次查询的线路与方向；首次使用则用默认线路
const startLine = localStorage.getItem(LAST_LINE_KEY) || "松江26路";
const startDir = localStorage.getItem(LAST_DIR_KEY) === "1" ? "1" : "0";
loadLine(startLine, startDir);
