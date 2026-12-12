(() => {
  const DEFAULT_MIN_TEMP = 40;
  const DEFAULT_MAX_TEMP = 120;
  const POLL_INTERVAL_MS = 2000;

  const SVG_NS = "http://www.w3.org/2000/svg";
  const W = 760;
  const H = 450;
  const M = { top: 30, right: 30, bottom: 56, left: 66 };
  const plotW = W - M.left - M.right;
  const plotH = H - M.top - M.bottom;

  const COLORS = {
    plotBg: "#101316",
    alertZone: "rgba(255, 69, 0, 0.09)",
    normalZone: "rgba(115, 201, 29, 0.035)",
    grid: "#22272d",
    frame: "#434c56",
    axisText: "#939ea9",
    axisTitle: "#d0d7de",
    curve: "#f5b700",
    alarm: "#ff4500",
    ok: "#73c91d",
    calloutBgOk: "#162411",
    calloutBgAlert: "#2f1208"
  };

  const state = {
    version: null,
    points: [],
    a: 0,
    b: 0,
    cutTemp: null,
    minTemp: DEFAULT_MIN_TEMP,
    maxTemp: DEFAULT_MAX_TEMP,
    currentTemp: 75,
    ready: false
  };

  // Elementos do DOM
  const headerSubtitle = document.getElementById("headerSubtitle");
  const errorBanner = document.getElementById("errorBanner");
  const tempSlider = document.getElementById("tempSlider");
  const tempNumber = document.getElementById("tempNumber");
  const boundMin = document.getElementById("boundMin");
  const boundMid = document.getElementById("boundMid");
  const boundMax = document.getElementById("boundMax");
  const statusBox = document.getElementById("statusBox");
  const statusText = document.getElementById("statusText");
  const statusHint = document.getElementById("statusHint");
  const probThresholdNote = document.getElementById("probThresholdNote");
  const zValueEl = document.getElementById("zValue");
  const probValueEl = document.getElementById("probValue");
  const probBarFill = document.getElementById("probBarFill");
  const eqLinear = document.getElementById("eqLinear");
  const liveCalc = document.getElementById("liveCalc");
  const paramA = document.getElementById("paramA");
  const paramB = document.getElementById("paramB");
  const paramCut = document.getElementById("paramCut");
  const svg = document.getElementById("sigmoidChart");
  const tooltip = document.getElementById("chartTooltip");

  const fmt = (value, decimals = 2) =>
    value.toLocaleString("pt-BR", {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals
    });

  // Na regressão logística a sigmoide tende assintoticamente a 0% e 100%, sem jamais atingi-los
  function formatProbPct(prob, decimals = 2) {
    const factor = Math.pow(10, decimals);
    const minVal = 1 / factor;
    const maxVal = 100 - minVal;
    let rounded = Math.round(prob * 100 * factor) / factor;

    if (rounded < minVal) rounded = minVal;
    if (rounded > maxVal) rounded = maxVal;
    if (prob < 0.5 && rounded >= 50) rounded = 50 - minVal;
    if (prob >= 0.5 && rounded < 50) rounded = 50;

    return {
      value: rounded,
      text: fmt(rounded, decimals)
    };
  }

  function computeZ(x) {
    return state.a * x + state.b;
  }

  function computeProb(z) {
    return 1 / (1 + Math.exp(-z));
  }

  function xToSvg(x) {
    return M.left + ((x - state.minTemp) / (state.maxTemp - state.minTemp)) * plotW;
  }

  function yToSvg(p) {
    return M.top + (1 - p) * plotH;
  }

  function svgToX(sx) {
    return state.minTemp + ((sx - M.left) / plotW) * (state.maxTemp - state.minTemp);
  }

  function el(tag, attrs = {}, text = null) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, v);
    }
    if (text !== null) node.textContent = text;
    return node;
  }

  function showError(message) {
    errorBanner.textContent = message;
    errorBanner.hidden = false;
  }

  function clearError() {
    errorBanner.textContent = "";
    errorBanner.hidden = true;
  }

  function computeAxisRange(points) {
    let minT = DEFAULT_MIN_TEMP;
    let maxT = DEFAULT_MAX_TEMP;
    for (const pt of points) {
      if (pt.x < minT) minT = Math.floor(pt.x / 10) * 10;
      if (pt.x > maxT) maxT = Math.ceil(pt.x / 10) * 10;
    }
    return { minT, maxT };
  }

  function buildChart() {
    svg.innerHTML = "";
    tooltip.classList.remove("visible");

    // Fundo do visor CNC
    svg.appendChild(el("rect", {
      x: 0,
      y: 0,
      width: W,
      height: H,
      fill: COLORS.plotBg
    }));

    // Faixas de risco (acima e abaixo de 50%)
    const y50 = yToSvg(0.5);
    svg.appendChild(el("rect", {
      x: M.left,
      y: M.top,
      width: plotW,
      height: y50 - M.top,
      fill: COLORS.alertZone
    }));
    svg.appendChild(el("rect", {
      x: M.left,
      y: y50,
      width: plotW,
      height: M.top + plotH - y50,
      fill: COLORS.normalZone
    }));

    svg.appendChild(el("text", {
      x: M.left + 12,
      y: M.top + 20,
      fill: COLORS.alarm,
      "font-family": "IBM Plex Mono, monospace",
      "font-size": "11",
      "font-weight": "600",
      "letter-spacing": "0.08em",
      opacity: "0.85"
    }, "FAIXA DE ALERTA // PARADA RECOMENDADA (≥ 50%)"));

    svg.appendChild(el("text", {
      x: M.left + plotW - 12,
      y: M.top + plotH - 12,
      "text-anchor": "end",
      fill: COLORS.ok,
      "font-family": "IBM Plex Mono, monospace",
      "font-size": "11",
      "font-weight": "600",
      "letter-spacing": "0.08em",
      opacity: "0.78"
    }, "OPERAÇÃO NORMAL (< 50%)"));

    // Grade horizontal (0% a 100%)
    for (let pct = 0; pct <= 100; pct += 25) {
      const y = yToSvg(pct / 100);
      const isCut = pct === 50;
      svg.appendChild(el("line", {
        x1: M.left,
        y1: y,
        x2: M.left + plotW,
        y2: y,
        stroke: isCut ? COLORS.alarm : COLORS.grid,
        "stroke-width": isCut ? "1.6" : "1",
        "stroke-dasharray": isCut ? "7 5" : "none",
        opacity: isCut ? "0.9" : "1"
      }));

      svg.appendChild(el("text", {
        x: M.left - 10,
        y: y + 4,
        "text-anchor": "end",
        fill: isCut ? COLORS.alarm : COLORS.axisText,
        "font-family": "IBM Plex Mono, monospace",
        "font-size": "11.5",
        "font-weight": isCut ? "700" : "500"
      }, `${pct}%`));
    }

    // Grade vertical (X)
    const span = state.maxTemp - state.minTemp;
    const tickStep = span <= 100 ? 10 : 20;
    for (let t = state.minTemp; t <= state.maxTemp; t += tickStep) {
      const x = xToSvg(t);
      svg.appendChild(el("line", {
        x1: x,
        y1: M.top,
        x2: x,
        y2: M.top + plotH,
        stroke: COLORS.grid,
        "stroke-width": "1"
      }));

      svg.appendChild(el("text", {
        x: x,
        y: M.top + plotH + 20,
        "text-anchor": "middle",
        fill: COLORS.axisText,
        "font-family": "IBM Plex Mono, monospace",
        "font-size": "11.5"
      }, `${t}°`));
    }

    // Linha vertical de referência do corte 50% (se estiver dentro do eixo)
    if (state.cutTemp !== null && state.cutTemp >= state.minTemp && state.cutTemp <= state.maxTemp) {
      const xCut = xToSvg(state.cutTemp);
      svg.appendChild(el("line", {
        x1: xCut,
        y1: y50,
        x2: xCut,
        y2: M.top + plotH,
        stroke: COLORS.alarm,
        "stroke-width": "1",
        "stroke-dasharray": "3 4",
        opacity: "0.55"
      }));
    }

    // Moldura do gráfico
    svg.appendChild(el("rect", {
      x: M.left,
      y: M.top,
      width: plotW,
      height: plotH,
      fill: "none",
      stroke: COLORS.frame,
      "stroke-width": "1.2"
    }));

    // Títulos dos eixos
    svg.appendChild(el("text", {
      x: M.left + plotW / 2,
      y: H - 12,
      "text-anchor": "middle",
      fill: COLORS.axisTitle,
      "font-family": "IBM Plex Mono, monospace",
      "font-size": "12",
      "font-weight": "600",
      "letter-spacing": "0.06em"
    }, "TEMPERATURA DO MOTOR (°C)"));

    svg.appendChild(el("text", {
      x: 19,
      y: M.top + plotH / 2,
      "text-anchor": "middle",
      fill: COLORS.axisTitle,
      "font-family": "IBM Plex Mono, monospace",
      "font-size": "12",
      "font-weight": "600",
      "letter-spacing": "0.06em",
      transform: `rotate(-90 19 ${M.top + plotH / 2})`
    }, "PROBABILIDADE DE FALHA (%)"));

    // Curva Sigmoide P(x)
    const steps = 220;
    const pathParts = [];
    for (let i = 0; i <= steps; i++) {
      const xVal = state.minTemp + (i / steps) * (state.maxTemp - state.minTemp);
      const pVal = computeProb(computeZ(xVal));
      const cmd = i === 0 ? "M" : "L";
      pathParts.push(`${cmd}${xToSvg(xVal).toFixed(2)},${yToSvg(pVal).toFixed(2)}`);
    }
    svg.appendChild(el("path", {
      d: pathParts.join(" "),
      fill: "none",
      stroke: COLORS.curve,
      "stroke-width": "2.8",
      "stroke-linecap": "square"
    }));

    // Elementos dinâmicos da mira do operador
    const activeGroup = el("g", { id: "activeOperatorGroup" });
    activeGroup.appendChild(el("line", {
      id: "guideV",
      stroke: "#eef1f4",
      "stroke-width": "1.2",
      "stroke-dasharray": "4 4",
      opacity: "0.6"
    }));
    activeGroup.appendChild(el("line", {
      id: "guideH",
      stroke: "#eef1f4",
      "stroke-width": "1.2",
      "stroke-dasharray": "4 4",
      opacity: "0.6"
    }));
    activeGroup.appendChild(el("circle", {
      id: "activeRing",
      r: "12",
      fill: "none",
      "stroke-width": "1.6",
      opacity: "0.85"
    }));
    activeGroup.appendChild(el("circle", {
      id: "activePoint",
      r: "5.5",
      fill: "#ffffff",
      "stroke-width": "2.5"
    }));

    const calloutG = el("g", { id: "activeCallout" });
    calloutG.appendChild(el("rect", {
      id: "calloutBg",
      height: "26",
      "stroke-width": "1.4"
    }));
    calloutG.appendChild(el("text", {
      id: "calloutText",
      fill: "#eef1f4",
      "font-family": "IBM Plex Mono, monospace",
      "font-size": "12",
      "font-weight": "700",
      "text-anchor": "middle"
    }));
    activeGroup.appendChild(calloutG);
    svg.appendChild(activeGroup);

    // Área interativa de clique/arrasto
    const hitArea = el("rect", {
      id: "plotHitArea",
      x: M.left,
      y: M.top,
      width: plotW,
      height: plotH,
      fill: "transparent",
      style: "cursor: crosshair"
    });
    svg.appendChild(hitArea);

    // Pontos reais vindos de dados.txt (marcadores geométricos secos)
    const pointsGroup = el("g", { id: "realDataPoints" });
    state.points.forEach((pt) => {
      const cx = xToSvg(pt.x);
      const cy = yToSvg(pt.y);
      const color = pt.y === 1 ? COLORS.alarm : COLORS.ok;

      const g = el("g", { style: "cursor: pointer" });
      g.appendChild(el("circle", {
        cx,
        cy,
        r: "11",
        fill: "transparent"
      }));
      g.appendChild(el("rect", {
        x: cx - 4.5,
        y: cy - 4.5,
        width: "9",
        height: "9",
        fill: color,
        stroke: COLORS.plotBg,
        "stroke-width": "1.6"
      }));

      const showTip = () => {
        const rect = svg.getBoundingClientRect();
        const px = (cx / W) * rect.width;
        const py = (cy / H) * rect.height;
        tooltip.innerHTML =
          `<strong>${pt.id}</strong> · ${fmt(pt.x, Number.isInteger(pt.x) ? 0 : 1)} °C<br>` +
          `Registro: ${pt.y === 1 ? "FALHA (1)" : "SEM FALHA (0)"}`;
        tooltip.style.left = `${px}px`;
        tooltip.style.top = `${py}px`;
        tooltip.style.transform = pt.y === 1 ? "translate(-50%, 16px)" : "translate(-50%, -120%)";
        tooltip.classList.add("visible");
      };

      const hideTip = () => tooltip.classList.remove("visible");

      g.addEventListener("mouseenter", showTip);
      g.addEventListener("mouseleave", hideTip);
      g.addEventListener("click", () => updateTemperature(pt.x));

      pointsGroup.appendChild(g);
    });
    svg.appendChild(pointsGroup);

    // Arrastar/clicar no gráfico
    let isDragging = false;
    const pickFromPointer = (evt) => {
      const rect = svg.getBoundingClientRect();
      const sx = ((evt.clientX - rect.left) / rect.width) * W;
      let temp = svgToX(sx);
      temp = Math.max(state.minTemp, Math.min(state.maxTemp, Math.round(temp * 10) / 10));
      updateTemperature(temp);
    };

    hitArea.addEventListener("pointerdown", (evt) => {
      isDragging = true;
      hitArea.setPointerCapture(evt.pointerId);
      pickFromPointer(evt);
    });
    hitArea.addEventListener("pointermove", (evt) => {
      if (isDragging) pickFromPointer(evt);
    });
    hitArea.addEventListener("pointerup", () => {
      isDragging = false;
    });
    hitArea.addEventListener("pointercancel", () => {
      isDragging = false;
    });
  }

  function updateTemperature(temp, syncNumberInput = true) {
    if (!state.ready) return;

    state.currentTemp = Math.max(state.minTemp, Math.min(state.maxTemp, temp));

    tempSlider.value = state.currentTemp;
    if (syncNumberInput) {
      tempNumber.value = state.currentTemp;
    }

    const z = computeZ(state.currentTemp);
    const prob = computeProb(z);
    const probDisplay = formatProbPct(prob, 2);
    const isAlert = prob >= 0.5;
    const signB = state.b >= 0 ? "+" : "−";

    tempSlider.style.setProperty("--thumb-color", isAlert ? COLORS.alarm : COLORS.ok);

    zValueEl.textContent = `${z >= 0 ? "+" : ""}${fmt(z, 3)}`;
    probValueEl.textContent = `${probDisplay.text}%`;
    probValueEl.className = `gauge-number ${isAlert ? "prob-alert" : "prob-normal"}`;
    const visualBarPct = Math.min(99.6, Math.max(0.4, probDisplay.value));
    probBarFill.style.width = `${visualBarPct.toFixed(2)}%`;
    probBarFill.classList.toggle("is-alert", isAlert);

    if (state.cutTemp !== null) {
      const diff = state.currentTemp - state.cutTemp;
      probThresholdNote.textContent =
        diff >= 0
          ? `+${fmt(diff, 1)} °C ACIMA DO CORTE`
          : `${fmt(Math.abs(diff), 1)} °C ABAIXO DO CORTE`;
    } else {
      probThresholdNote.textContent = "";
    }

    statusBox.classList.toggle("is-alert", isAlert);
    if (isAlert) {
      statusText.textContent = "Alerta: Risco de Falha";
      statusHint.textContent =
        "Limite de 50% ultrapassado. Risco de travamento de mancal ou sobrecarga térmica — interrompa o avanço e inspecione o motor.";
    } else {
      statusText.textContent = "Operação Normal";
      statusHint.textContent =
        "Temperatura sob controle abaixo do corte de 50%. Ciclo de usinagem liberado para operação contínua.";
    }

    liveCalc.textContent =
      `x = ${fmt(state.currentTemp, 1)} °C  →  z = ${fmt(state.a, 4)} × ${fmt(state.currentTemp, 1)} ${signB} ${fmt(Math.abs(state.b), 4)} = ${fmt(z, 3)}  →  P = ${probDisplay.text}%`;

    // Atualiza mira do operador no gráfico
    const cx = xToSvg(state.currentTemp);
    const cy = yToSvg(prob);
    const pointColor = isAlert ? COLORS.alarm : COLORS.ok;

    const guideV = document.getElementById("guideV");
    const guideH = document.getElementById("guideH");
    const activeRing = document.getElementById("activeRing");
    const activePoint = document.getElementById("activePoint");
    const calloutBg = document.getElementById("calloutBg");
    const calloutText = document.getElementById("calloutText");

    guideV.setAttribute("x1", cx);
    guideV.setAttribute("y1", cy);
    guideV.setAttribute("x2", cx);
    guideV.setAttribute("y2", M.top + plotH);

    guideH.setAttribute("x1", M.left);
    guideH.setAttribute("y1", cy);
    guideH.setAttribute("x2", cx);
    guideH.setAttribute("y2", cy);

    activeRing.setAttribute("cx", cx);
    activeRing.setAttribute("cy", cy);
    activeRing.setAttribute("stroke", pointColor);

    activePoint.setAttribute("cx", cx);
    activePoint.setAttribute("cy", cy);
    activePoint.setAttribute("stroke", pointColor);

    const label = `${fmt(state.currentTemp, 1)} °C | ${probDisplay.text}%`;
    calloutText.textContent = label;

    const boxW = Math.max(150, label.length * 7.8 + 20);
    let boxX = cx - boxW / 2;
    if (boxX < M.left + 8) boxX = M.left + 8;
    if (boxX + boxW > M.left + plotW - 8) boxX = M.left + plotW - boxW - 8;

    let boxY = cy - 42;
    if (boxY < M.top + 8) boxY = cy + 18;

    calloutBg.setAttribute("x", boxX);
    calloutBg.setAttribute("y", boxY);
    calloutBg.setAttribute("width", boxW);
    calloutBg.setAttribute("fill", isAlert ? COLORS.calloutBgAlert : COLORS.calloutBgOk);
    calloutBg.setAttribute("stroke", pointColor);

    calloutText.setAttribute("x", boxX + boxW / 2);
    calloutText.setAttribute("y", boxY + 17);
  }

  function applyModelPayload(data) {
    const { points, model, version, updatedAt } = data;
    const { minT, maxT } = computeAxisRange(points);

    state.version = version;
    state.points = points;
    state.a = model.a;
    state.b = model.b;
    state.cutTemp = model.cutTemp;
    state.minTemp = minT;
    state.maxTemp = maxT;
    state.ready = true;

    tempSlider.min = minT;
    tempSlider.max = maxT;
    tempNumber.min = minT;
    tempNumber.max = maxT;
    boundMin.textContent = `${minT} °C`;
    boundMid.textContent = `${Math.round((minT + maxT) / 2)} °C`;
    boundMax.textContent = `${maxT} °C`;

    const hora = updatedAt ? updatedAt.slice(11, 19) : "";
    headerSubtitle.textContent =
      `dados.txt · ${points.length} leituras de motor${hora ? ` · sync ${hora}` : ""}`;

    const signB = state.b >= 0 ? "+" : "−";
    eqLinear.textContent = `z = ${fmt(state.a, 4)} · x ${signB} ${fmt(Math.abs(state.b), 4)}`;
    paramA.textContent = fmt(state.a, 4);
    paramB.textContent = fmt(state.b, 4);
    paramCut.textContent = state.cutTemp !== null ? `${fmt(state.cutTemp, 1)} °C` : "—";

    buildChart();
    updateTemperature(state.currentTemp, document.activeElement !== tempNumber);
  }

  async function syncFromServer() {
    try {
      const response = await fetch("/api/modelo", { cache: "no-store" });
      const data = await response.json();

      if (!response.ok) {
        showError(data.error || "Falha ao ler dados.txt.");
        return;
      }

      clearError();
      if (data.version !== state.version) {
        applyModelPayload(data);
      }
    } catch {
      showError("Sem conexão com o servidor. Aguarde a reconexão ou verifique se server.py está em execução.");
    }
  }

  tempSlider.addEventListener("input", () => {
    updateTemperature(parseFloat(tempSlider.value));
  });

  tempNumber.addEventListener("input", () => {
    const val = parseFloat(tempNumber.value);
    if (!Number.isNaN(val) && val >= state.minTemp && val <= state.maxTemp) {
      updateTemperature(val, false);
    }
  });

  const commitNumberInput = () => {
    const val = parseFloat(tempNumber.value);
    if (Number.isNaN(val)) {
      tempNumber.value = state.currentTemp;
    } else {
      updateTemperature(val, true);
    }
  };

  tempNumber.addEventListener("change", commitNumberInput);
  tempNumber.addEventListener("blur", commitNumberInput);

  syncFromServer();
  setInterval(syncFromServer, POLL_INTERVAL_MS);
})();
