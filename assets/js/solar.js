/* ==========================================================================
   Solar Off-Grid Planner — calculation engine + UI
   ========================================================================== */
(function () {
  'use strict';

  /* ------------------------------------------------------------------------
     Engineering data tables
     ------------------------------------------------------------------------ */
  const CHEMISTRIES = {
    lifepo4: {
      id: 'lifepo4',
      name: 'LiFePO4',
      subtitle: 'ליתיום ברזל פוספט — מומלץ',
      badge: 'מומלץ',
      badgeClass: 'pill-green',
      dod: 85,
      eff: 0.95,
      nominal24: 25.6,
      nominal48: 51.2,
      cycles: '~4,000+ מחזורים',
      kgPerKwh: 9.5,
      maxC: 0.50,
      cLabel: '0.5C',
      minSoC: 15,
      isLeadAcid: false,
      mpptProfile: 'פרופיל טעינה LiFePO4 (Bulk/Absorption ללא Float ממושך)'
    },
    nmc: {
      id: 'nmc',
      name: 'ליתיום-יון NMC',
      subtitle: 'צפיפות אנרגיה גבוהה ומשקל קל',
      badge: 'הקלה ביותר',
      badgeClass: 'pill-blue',
      dod: 80,
      eff: 0.93,
      nominal24: 25.2,
      nominal48: 50.4,
      cycles: '~1,500 מחזורים',
      kgPerKwh: 7.0,
      maxC: 0.50,
      cLabel: '0.5C',
      minSoC: 20,
      isLeadAcid: false,
      mpptProfile: 'פרופיל ליתיום-יון NMC מותאם למתח תא עם BMS מבוקר טמפרטורה'
    },
    gel: {
      id: 'gel',
      name: "ג'ל (GEL)",
      subtitle: 'עופרת-חומצה אטומה (פריקה עד 50%)',
      badge: '50% DoD',
      badgeClass: 'pill-amber',
      dod: 50,
      eff: 0.82,
      nominal24: 24.0,
      nominal48: 48.0,
      cycles: '~800 מחזורים',
      kgPerKwh: 32.0,
      maxC: 0.15,
      cLabel: '0.15C',
      minSoC: 50,
      isLeadAcid: true,
      mpptProfile: 'פרופיל GEL תלת-שלבי + פיצוי טמפרטורה (והגבלת זרם טעינה עד 0.15C)'
    },
    agm: {
      id: 'agm',
      name: 'AGM',
      subtitle: 'עופרת-חומצה ספוגית (פריקה עד 50%)',
      badge: 'עלות נמוכה',
      badgeClass: '',
      dod: 50,
      eff: 0.85,
      nominal24: 24.0,
      nominal48: 48.0,
      cycles: '~600 מחזורים',
      kgPerKwh: 30.0,
      maxC: 0.20,
      cLabel: '0.20C',
      minSoC: 50,
      isLeadAcid: true,
      mpptProfile: 'פרופיל AGM תלת-שלבי + פיצוי טמפרטורה (והגבלת זרם טעינה עד 0.20C)'
    }
  };

  const CHEM_IDS = Object.keys(CHEMISTRIES);

  const REGIONS = {
    rinatya:   { name: 'רינתיה / מרכז והשפלה', psh: 3.3, tilt: '40°–45°' },
    north:     { name: 'צפון / גליל',          psh: 2.9, tilt: '45°' },
    jerusalem: { name: 'ירושלים והרי יהודה',   psh: 3.2, tilt: '40°–45°' },
    negev:     { name: 'דרום ונגב',            psh: 3.9, tilt: '40°' },
    arava:     { name: 'ערבה ואילת',           psh: 4.4, tilt: '35°–40°' }
  };

  const SUPPLY_EFF = { dc: 0.92, ac: 0.82 };
  const MPPT_CABLE_EFF = 0.96;
  const STD_BREAKERS = [10, 16, 20, 25, 32, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500];
  const BATTERY_STEPS_AH = [10, 20, 30, 50, 75, 100, 150, 200, 250, 300];

  // 7-day winter storm profile (constant — defined once, not on every calculation)
  const STORM_PROFILE = [
    { day: 'יום 1', weather: 'שמש חורפית', factor: 1.00 },
    { day: 'יום 2', weather: 'סופה חזקה',  factor: 0.15 },
    { day: 'יום 3', weather: 'סופה חזקה',  factor: 0.10 },
    { day: 'יום 4', weather: 'מעונן',      factor: 0.40 },
    { day: 'יום 5', weather: 'התבהרות',    factor: 1.00 },
    { day: 'יום 6', weather: 'שמש',        factor: 1.10 },
    { day: 'יום 7', weather: 'שמש',        factor: 1.10 }
  ];

  /* ------------------------------------------------------------------------
     State
     ------------------------------------------------------------------------ */
  const state = {
    watts: 60,
    chemistry: 'lifepo4',
    region: 'rinatya',
    supply: 'dc',
    hours: 24,
    autonomy: 2.5,
    recovery: 1.50,
    psh: 3.3,
    dodOverride: null,
    effOverride: null
  };

  let currentCalc = null;
  let currentSim = null;

  /* ------------------------------------------------------------------------
     DOM references (looked up once)
     ------------------------------------------------------------------------ */
  const $ = id => document.getElementById(id);
  const dom = {
    inputPower: $('inputPower'),
    sliderPower: $('sliderPower'),
    livePowerBadge: $('livePowerBadge'),
    freeRangeBadge: $('freeRangeBadge'),
    sysVoltageBadge: $('sysVoltageBadge'),
    btnMinus: $('btnMinus'),
    btnPlus: $('btnPlus'),
    chips: Array.from(document.querySelectorAll('.chip[data-watts]')),

    chemGrid: $('chemGrid'),
    selectedChemPill: $('selectedChemPill'),
    impactStats: $('impactStats'),
    impactAlert: $('impactAlert'),

    selectRegion: $('selectRegion'),
    selectSupply: $('selectSupply'),
    sliderHours: $('sliderHours'),
    valHours: $('valHours'),
    sliderAutonomy: $('sliderAutonomy'),
    valAutonomy: $('valAutonomy'),
    sliderRecovery: $('sliderRecovery'),
    valRecovery: $('valRecovery'),
    sliderPSH: $('sliderPSH'),
    valPSH: $('valPSH'),
    sliderDoD: $('sliderDoD'),
    valDoD: $('valDoD'),
    sliderEff: $('sliderEff'),
    valEff: $('valEff'),
    overrideStatus: $('overrideStatus'),
    btnResetOverrides: $('btnResetOverrides'),

    summarySubtitle: $('summarySubtitle'),
    kpiPvVal: $('kpiPvVal'),
    kpiPvMeta: $('kpiPvMeta'),
    kpiBatVal: $('kpiBatVal'),
    kpiBatMeta: $('kpiBatMeta'),
    kpiMpptVal: $('kpiMpptVal'),
    kpiMpptMeta: $('kpiMpptMeta'),
    kpiBalVal: $('kpiBalVal'),
    kpiBalMeta: $('kpiBalMeta'),
    resultsStatus: $('resultsStatus'),

    bomTag: $('bomTag'),
    bomBody: $('bomBody'),

    stormPill: $('stormPill'),
    chartStage: $('chartStage'),
    stormSvg: $('stormSvg'),
    chartTooltip: $('chartTooltip'),

    compareBody: $('compareBody'),
    btnCopy: $('btnCopy'),
    btnPrint: $('btnPrint'),
    toast: $('toast')
  };

  /* ------------------------------------------------------------------------
     Formatting helpers
     Intl.NumberFormat objects are cached: creating one per call
     (as Number.toLocaleString does) is slow and this runs ~100× per render.
     ------------------------------------------------------------------------ */
  const numberFormats = new Map();
  function fmt(val, dec = 0) {
    let f = numberFormats.get(dec);
    if (!f) {
      f = new Intl.NumberFormat('he-IL', { minimumFractionDigits: dec, maximumFractionDigits: dec });
      numberFormats.set(dec, f);
    }
    return f.format(Number(val));
  }

  function fmtWatts(w) {
    return fmt(w, Number.isInteger(w) ? 0 : 1);
  }

  function nextBreaker(amps) {
    for (const b of STD_BREAKERS) {
      if (b >= amps) return b;
    }
    return Math.ceil(amps / 50) * 50;
  }

  function copperGauge(amps) {
    if (amps <= 16) return '4 ממ"ר';
    if (amps <= 25) return '6 ממ"ר';
    if (amps <= 42) return '10 ממ"ר';
    if (amps <= 65) return '16 ממ"ר';
    if (amps <= 95) return '25 ממ"ר';
    if (amps <= 130) return '35 ממ"ר';
    if (amps <= 175) return '50 ממ"ר';
    return '70 ממ"ר (או זוג כבלים במקביל)';
  }

  function defaultOverallEff(chemId) {
    const chem = CHEMISTRIES[chemId];
    const loadEff = SUPPLY_EFF[state.supply];
    return Math.round(loadEff * chem.eff * MPPT_CABLE_EFF * 100);
  }

  /* ------------------------------------------------------------------------
     Component sizing
     ------------------------------------------------------------------------ */
  function sizeBatteryBank(requiredAh, systemV, chem) {
    const nominalV = systemV === 48 ? chem.nominal48 : chem.nominal24;

    if (chem.isLeadAcid) {
      const seriesCount = systemV / 12; // 2 for 24V, 4 for 48V
      let unitAh, parallelStrings;
      if (requiredAh <= 250) {
        unitAh = BATTERY_STEPS_AH.find(s => s >= requiredAh) || 250;
        parallelStrings = 1;
      } else {
        unitAh = 200;
        parallelStrings = Math.ceil(requiredAh / 200);
      }
      const totalAh = unitAh * parallelStrings;
      const totalWh = totalAh * nominalV;
      const totalUnits = seriesCount * parallelStrings;
      const weightKg = Math.round((totalWh / 1000) * chem.kgPerKwh);

      const layoutDesc = parallelStrings === 1
        ? `${seriesCount} × מצברי ${chem.name} 12V/${unitAh}Ah בחיבור טורי`
        : `${totalUnits} × מצברי ${chem.name} 12V/${unitAh}Ah (${seriesCount} בטור × ${parallelStrings} במקביל)`;

      return {
        totalAh,
        totalWh,
        weightKg,
        needsBalancer: true,
        configText: `${layoutDesc} — סה"כ ${fmt(totalWh / 1000, 2)} kWh (${nominalV}V / ${fmt(totalAh)}Ah)`,
        bomNote: 'חובה להתקין Battery Balancer לאיזון מתח בין מצברי ה-12V המחוברים בטור ולמנוע הזדקנות מוקדמת.'
      };
    }

    // Lithium (LiFePO4 / NMC)
    if (requiredAh <= 300) {
      const totalAh = BATTERY_STEPS_AH.find(s => s >= requiredAh) || 300;
      const totalWh = totalAh * nominalV;
      const weightKg = Math.round((totalWh / 1000) * chem.kgPerKwh);
      return {
        totalAh,
        totalWh,
        weightKg,
        needsBalancer: false,
        configText: `מצבר ${chem.name} ${nominalV}V / ${totalAh}Ah (${fmt(totalWh / 1000, 2)} kWh)`,
        bomNote: `יחידה אחת עם BMS פנימי מובנה. משקל משוער בארון: ~${fmt(weightKg)} ק"ג.`
      };
    }

    const qty = Math.ceil(requiredAh / 200);
    const totalAh = qty * 200;
    const totalWh = totalAh * nominalV;
    const weightKg = Math.round((totalWh / 1000) * chem.kgPerKwh);
    return {
      totalAh,
      totalWh,
      weightKg,
      needsBalancer: false,
      configText: `${qty} × מצברי ${chem.name} ${nominalV}V / 200Ah במקביל (${fmt(totalWh / 1000, 2)} kWh)`,
      bomNote: `חיבור מקבילי על פס צבירה (Busbar) עם כבלים שווי אורך ו-BMS מובנה. משקל משוער: ~${fmt(weightKg)} ק"ג.`
    };
  }

  function sizePanels(recommendedPvW) {
    let singleW = 450;
    if (recommendedPvW <= 120) singleW = 150;
    else if (recommendedPvW <= 260) singleW = 300;
    const count = Math.max(1, Math.ceil(recommendedPvW / singleW));
    return { count, singleW, totalW: count * singleW };
  }

  function sizeMppt(maxChargeA, panelCount, systemV, chem) {
    let rating = 'MPPT 100/40';
    let qty = 1;

    if (maxChargeA > 100) {
      qty = Math.ceil(maxChargeA / 85);
      const perUnit = maxChargeA / qty;
      const code = perUnit <= 70 ? '250/70' : perUnit <= 85 ? '250/85' : '250/100';
      rating = `${qty} × MPPT ${code}`;
    } else if (maxChargeA <= 15) {
      rating = systemV === 48 ? 'MPPT 150/35' : 'MPPT 75/15';
    } else if (maxChargeA <= 20) {
      rating = systemV === 48 ? 'MPPT 150/35' : 'MPPT 100/20';
    } else if (maxChargeA <= 30) {
      rating = systemV === 48 ? 'MPPT 150/35' : 'MPPT 100/30';
    } else if (maxChargeA <= 40) {
      rating = systemV === 48 ? 'MPPT 150/45' : (panelCount >= 3 ? 'MPPT 150/45' : 'MPPT 100/40');
    } else if (maxChargeA <= 50) {
      rating = panelCount >= 3 || systemV === 48 ? 'MPPT 150/60' : 'MPPT 100/50';
    } else if (maxChargeA <= 60) {
      rating = 'MPPT 150/60';
    } else if (maxChargeA <= 70) {
      rating = 'MPPT 150/70';
    } else if (maxChargeA <= 85) {
      rating = 'MPPT 150/85';
    } else {
      rating = panelCount >= 6 ? 'MPPT 250/100' : 'MPPT 150/100';
    }

    const wiringNote = panelCount === 1
      ? 'פאנל בודד (מתח Voc קר ~46V).'
      : panelCount === 2
        ? 'חיבור 2 פאנלים במקביל עבור בקר 100V, או בטור עבור בקר 150V (למניעת חריגת Voc בחורף).'
        : 'חיבור במחרוזות טוריות-מקביליות בהתאם למתח Voc המרבי של הבקר.';

    return { rating, qty, note: `${chem.mpptProfile}. ${wiringNote}` };
  }

  /* ------------------------------------------------------------------------
     Core engineering engine (unchanged formulas)
     ------------------------------------------------------------------------ */
  function computeSystem(chemId, useOverrides) {
    const chem = CHEMISTRIES[chemId];
    const watts = Math.max(1, Number(state.watts) || 60);
    const hours = Number(state.hours);
    const autonomy = Number(state.autonomy);
    const recovery = Number(state.recovery);
    const psh = Number(state.psh);
    const region = REGIONS[state.region] || REGIONS.rinatya;
    const isDC = state.supply === 'dc';
    const loadEff = SUPPLY_EFF[state.supply];

    const systemV = watts > 400 ? 48 : 24;
    const nominalV = systemV === 48 ? chem.nominal48 : chem.nominal24;

    const dod = (useOverrides && state.dodOverride !== null) ? Number(state.dodOverride) : chem.dod;
    const effPct = (useOverrides && state.effOverride !== null) ? Number(state.effOverride) : defaultOverallEff(chemId);
    const overallEff = effPct / 100;

    // Energy balance
    const dailyNetWh = watts * hours;
    const batteryDailyDrawWh = dailyNetWh / loadEff;
    const dailyGrossWh = dailyNetWh / overallEff;

    // Battery sizing
    const requiredBatteryWh = (batteryDailyDrawWh * autonomy) / (dod / 100);
    const requiredBatteryAh = requiredBatteryWh / nominalV;
    const bank = sizeBatteryBank(requiredBatteryAh, systemV, chem);
    const actualAutonomyDays = (bank.totalWh * (dod / 100)) / batteryDailyDrawWh;
    const actualAutonomyHours = actualAutonomyDays * 24;

    // PV sizing
    const minPvWatts = dailyGrossWh / psh;
    const recommendedPvWatts = minPvWatts * recovery;
    const panels = sizePanels(recommendedPvWatts);

    // Currents & C-rate check
    const maxChargeA = panels.totalW / nominalV;
    const safeMaxChargeA = bank.totalAh * chem.maxC;
    const actualCRate = maxChargeA / bank.totalAh;
    const cRateExceeded = maxChargeA > safeMaxChargeA * 1.02;

    const loadCurrentA = (batteryDailyDrawWh / Math.max(1, hours)) / nominalV;
    const maxBatCurrentA = Math.max(maxChargeA, loadCurrentA);

    const mppt = sizeMppt(maxChargeA, panels.count, systemV, chem);

    // Load supply
    let loadSupplyText, loadSupplyNote;
    if (isDC) {
      const dcRatedW = Math.max(30, Math.ceil((watts * 1.5) / 10) * 10);
      loadSupplyText = `ממיר DC-DC מיוצב (${systemV}V → 12V / 48V PoE) בהספק ≥${fmt(dcRatedW)}W`;
      loadSupplyNote = `הזנת DC ישירה בנצילות 92% ללא המרה כפולה (זרם עומס: ${fmt(loadCurrentA, 1)}A).`;
    } else {
      const invVA = Math.max(250, Math.ceil((watts * 2.2) / 50) * 50);
      loadSupplyText = `ממיר מתח 230V AC גל סינוס טהור (${systemV}V / ${fmt(invVA)}VA)`;
      loadSupplyNote = 'נצילות משוערת 82% כולל הפסדי המרה. יש לבחור ממיר עם מצב Eco / צריכה עצמית נמוכה.';
    }

    // Protection & cabling
    const pvStrings = panels.count <= 2 ? panels.count : Math.ceil(panels.count / 2);
    const pvBreakerA = nextBreaker(pvStrings * 13 * 1.25);
    const batBreakerA = nextBreaker(maxBatCurrentA * 1.25);
    const batCable = copperGauge(maxBatCurrentA);
    const pvCable = pvStrings > 1 ? '6 ממ"ר סולארי' : '4 ממ"ר סולארי';

    // 7-day winter storm simulation
    const minSafeSoC = Math.round(100 - dod);
    const effectiveChargeW = Math.min(panels.totalW, safeMaxChargeA * nominalV);
    const chargePathEff = overallEff / loadEff; // battery + MPPT/cable efficiency

    let curWh = bank.totalWh;
    let minReachedSoC = 100;
    let droppedBelow = false;

    const simDays = STORM_PROFILE.map(d => {
      const genWh = effectiveChargeW * (psh * d.factor) * chargePathEff;
      curWh = Math.max(0, Math.min(bank.totalWh, curWh + genWh - batteryDailyDrawWh));
      const soc = Number(((curWh / bank.totalWh) * 100).toFixed(1));
      if (soc < minReachedSoC) minReachedSoC = soc;
      if (soc < minSafeSoC) droppedBelow = true;
      return {
        day: d.day,
        weather: d.weather,
        genWh: Math.round(genWh),
        consWh: Math.round(batteryDailyDrawWh),
        soc
      };
    });

    return {
      chem, watts, hours, autonomy, recovery, psh, region, isDC, systemV, nominalV, dod, effPct,
      dailyNetWh, dailyGrossWh, batteryDailyDrawWh, requiredBatteryWh, requiredBatteryAh,
      bank, actualAutonomyDays, actualAutonomyHours, panels, recommendedPvWatts,
      maxChargeA, safeMaxChargeA, actualCRate, cRateExceeded, mppt,
      loadSupplyText, loadSupplyNote, pvBreakerA, batBreakerA, batCable, pvCable,
      sim: { days: simDays, minSafeSoC, minReachedSoC, droppedBelow }
    };
  }

  /* ------------------------------------------------------------------------
     Rendering
     ------------------------------------------------------------------------ */

  // Chemistry cards are static — build them once, then only toggle the active state.
  function buildChemistryCards() {
    dom.chemGrid.innerHTML = CHEM_IDS.map(id => {
      const c = CHEMISTRIES[id];
      return `
        <button type="button" class="chem-card" data-chem="${c.id}" aria-pressed="false">
          <div class="chem-top">
            <div>
              <div class="chem-name">${c.name}</div>
              <div class="chem-sub">${c.subtitle}</div>
            </div>
            <span class="pill ${c.badgeClass}">${c.badge}</span>
          </div>
          <dl class="chem-specs tabular">
            <div><dt>ניצול (DoD)</dt><dd>${c.dod}%</dd></div>
            <div><dt>נצילות</dt><dd>${Math.round(c.eff * 100)}%</dd></div>
            <div><dt>קצב טעינה</dt><dd>${c.cLabel}</dd></div>
            <div><dt>משקל</dt><dd>~${c.kgPerKwh} ק"ג/kWh</dd></div>
          </dl>
        </button>`;
    }).join('');
  }

  function syncChemistryCards() {
    for (const btn of dom.chemGrid.children) {
      const active = btn.dataset.chem === state.chemistry;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }
  }

  function renderStormChart(sim, chem) {
    const W = 700, H = 285;
    const pad = { top: 26, right: 26, bottom: 56, left: 48 };
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;
    const baseY = pad.top + plotH;

    const inset = 22; // keep first/last point labels clear of the axis labels
    const xOf = i => pad.left + inset + (i / (sim.days.length - 1)) * (plotW - inset * 2);
    const yOf = pct => pad.top + plotH - (Math.max(0, Math.min(100, pct)) / 100) * plotH;

    const pts = sim.days.map((d, i) => ({ x: xOf(i), y: yOf(d.soc), d }));
    const lineD = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
    const areaD = `${lineD} L ${pts[pts.length - 1].x.toFixed(1)} ${baseY.toFixed(1)} L ${pts[0].x.toFixed(1)} ${baseY.toFixed(1)} Z`;
    const thresholdY = yOf(sim.minSafeSoC);

    const parts = [];
    parts.push(`
      <defs>
        <linearGradient id="socFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#059669" stop-opacity="0.22" />
          <stop offset="100%" stop-color="#059669" stop-opacity="0.01" />
        </linearGradient>
      </defs>`);

    for (const v of [0, 20, 40, 60, 80, 100]) {
      const y = yOf(v);
      parts.push(`<line x1="${pad.left}" y1="${y}" x2="${W - pad.right}" y2="${y}" stroke="#e2e8f0" stroke-width="1" />`);
      parts.push(`<text x="${pad.left - 10}" y="${y + 4}" text-anchor="end" font-size="11.5" font-weight="600" fill="#64748b">${v}%</text>`);
    }

    parts.push(`<rect x="${pad.left}" y="${thresholdY}" width="${plotW}" height="${baseY - thresholdY}" fill="#fef2f2" opacity="0.8" />`);
    parts.push(`<line x1="${pad.left}" y1="${thresholdY}" x2="${W - pad.right}" y2="${thresholdY}" stroke="#dc2626" stroke-width="2" stroke-dasharray="6 5" />`);
    parts.push(`<text x="${W - pad.right}" y="${thresholdY - 7}" text-anchor="end" font-size="11" font-weight="800" fill="#dc2626">סף מינימום מותר (${chem.name}): ${sim.minSafeSoC}%</text>`);
    parts.push(`<path d="${areaD}" fill="url(#socFill)" />`);
    parts.push(`<path d="${lineD}" fill="none" stroke="#0f172a" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" />`);

    pts.forEach((p, idx) => {
      const fill = p.d.soc < sim.minSafeSoC ? '#dc2626' : '#059669';
      parts.push(`<text x="${p.x}" y="${H - 30}" text-anchor="middle" font-size="12" font-weight="700" fill="#0f172a">${p.d.day}</text>`);
      parts.push(`<text x="${p.x}" y="${H - 12}" text-anchor="middle" font-size="10.5" fill="#64748b">${p.d.weather}</text>`);
      parts.push(`
        <g class="pt-hit" data-idx="${idx}">
          <circle cx="${p.x}" cy="${p.y}" r="18" fill="transparent" />
          <circle cx="${p.x}" cy="${p.y}" r="6" fill="${fill}" stroke="#ffffff" stroke-width="2.5" />
          <text x="${p.x}" y="${p.y - 12}" text-anchor="middle" font-size="11.5" font-weight="800" fill="#0f172a">${p.d.soc}%</text>
        </g>`);
    });

    dom.stormSvg.innerHTML = parts.join('');
  }

  // Tooltip uses event delegation: one set of listeners for the whole chart,
  // instead of re-attaching listeners to every point on every render.
  function showChartTip(hit) {
    if (!currentSim) return;
    const d = currentSim.days[Number(hit.dataset.idx)];
    if (!d) return;
    dom.chartTooltip.innerHTML = `
      <div class="tip-title">${d.day} — ${d.weather}</div>
      <div>ייצור סולארי: <strong>${fmt(d.genWh)} Wh</strong></div>
      <div>צריכה יומית: <strong>${fmt(d.consWh)} Wh</strong></div>
      <div>טעינת מצבר בסוף היום: <strong>${d.soc}%</strong></div>`;
    const stageRect = dom.chartStage.getBoundingClientRect();
    const ptRect = hit.getBoundingClientRect();
    const tipW = dom.chartTooltip.offsetWidth || 210;
    const left = Math.min(stageRect.width - tipW - 4, Math.max(4, ptRect.left - stageRect.left + ptRect.width / 2 - tipW / 2));
    const top = Math.max(4, ptRect.top - stageRect.top - 108);
    dom.chartTooltip.style.left = `${left}px`;
    dom.chartTooltip.style.top = `${top}px`;
    dom.chartTooltip.style.opacity = '1';
  }

  function hideChartTip() {
    dom.chartTooltip.style.opacity = '0';
  }

  function render() {
    // Each chemistry is computed once without overrides; the selected one is
    // recomputed with manual overrides only when overrides are actually set.
    const hasOverrides = state.dodOverride !== null || state.effOverride !== null;
    const byChem = {};
    for (const id of CHEM_IDS) byChem[id] = computeSystem(id, false);
    const calc = hasOverrides ? computeSystem(state.chemistry, true) : byChem[state.chemistry];
    const baseline = byChem.lifepo4;
    currentCalc = calc;
    currentSim = calc.sim;

    // Step 1 indicator
    dom.sysVoltageBadge.textContent = `מתח מערכת: ${calc.systemV}V DC`;

    // Step 2: chemistry + impact
    syncChemistryCards();
    dom.selectedChemPill.textContent = calc.chem.name;

    const capDiffPct = Math.round(((calc.requiredBatteryWh / baseline.requiredBatteryWh) - 1) * 100);
    const capDiffText = capDiffPct === 0 ? 'ללא שינוי' : (capDiffPct > 0 ? `+${capDiffPct}%` : `${capDiffPct}%`);

    dom.impactStats.innerHTML = `
      <div class="stat">
        <div class="stat-label">קיבולת לעומת LiFePO4</div>
        <div class="stat-value" dir="ltr">${capDiffText}</div>
        <div class="stat-note">נדרש: ${fmt(calc.requiredBatteryWh / 1000, 2)} kWh</div>
      </div>
      <div class="stat">
        <div class="stat-label">משקל משוער בארון</div>
        <div class="stat-value">~${fmt(calc.bank.weightKg)} ק"ג</div>
        <div class="stat-note">${calc.chem.kgPerKwh} ק"ג לכל kWh</div>
      </div>
      <div class="stat">
        <div class="stat-label">קצב טעינה (C-Rate)</div>
        <div class="stat-value">${fmt(calc.actualCRate, 2)}C</div>
        <div class="stat-note">מותר עד ${calc.chem.cLabel} (${fmt(calc.safeMaxChargeA, 1)}A)</div>
      </div>`;

    if (calc.cRateExceeded) {
      dom.impactAlert.innerHTML = `
        <div class="alert alert-danger">
          <strong>אזהרת קצב טעינה:</strong> זרם הטעינה המרבי מהפאנלים (${fmt(calc.maxChargeA, 1)}A = ${fmt(calc.actualCRate, 2)}C) גבוה מהמותר עבור ${calc.chem.name} (${fmt(calc.safeMaxChargeA, 1)}A = ${calc.chem.cLabel}). יש להגביל את זרם הטעינה בבקר ה-MPPT או לעבור למצבר LiFePO4.
        </div>`;
    } else if (calc.chem.isLeadAcid) {
      dom.impactAlert.innerHTML = `
        <div class="alert alert-warn">
          <strong>שימו לב (${calc.chem.name}):</strong> קצב הטעינה תקין (${fmt(calc.actualCRate, 2)}C), אבל אפשר לנצל רק 50% מהמצבר — ולכן הוא גדול וכבד יותר (~${fmt(calc.bank.weightKg)} ק"ג) ודורש Battery Balancer בין מצברי ה-12V.
        </div>`;
    } else {
      dom.impactAlert.innerHTML = `
        <div class="alert alert-ok">
          <strong>התאמה מלאה:</strong> זרם הטעינה (${fmt(calc.maxChargeA, 1)}A = ${fmt(calc.actualCRate, 2)}C) בטווח הבטוח של ${calc.chem.name}, כך שהמצבר נטען מהר אחרי ימי סופה.
        </div>`;
    }

    // Step 3: override status
    dom.overrideStatus.textContent = hasOverrides
      ? 'פעילים ערכים ידניים (יתאפסו בהחלפת סוג סוללה או הזנה)'
      : `ברירת מחדל עבור ${calc.chem.name}: ${calc.chem.dod}% DoD • ${defaultOverallEff(state.chemistry)}% נצילות`;
    dom.btnResetOverrides.hidden = !hasOverrides;

    // Results panel
    dom.summarySubtitle.textContent =
      `עבור ${fmtWatts(calc.watts)}W במשך ${calc.hours} שעות ביממה • ${calc.region.name} • ${fmt(calc.autonomy, 1)} ימי גיבוי • ${calc.chem.name}`;

    dom.kpiPvVal.textContent = `${fmt(calc.panels.totalW)} Wp`;
    dom.kpiPvMeta.textContent = `${calc.panels.count} פאנלים × ${calc.panels.singleW}W • זווית ${calc.region.tilt} לדרום`;

    dom.kpiBatVal.textContent = `${fmt(calc.bank.totalWh / 1000, 2)} kWh`;
    dom.kpiBatMeta.textContent = `${calc.nominalV}V / ${fmt(calc.bank.totalAh)}Ah • ${calc.chem.name} • ~${fmt(calc.bank.weightKg)} ק"ג`;

    dom.kpiMpptVal.textContent = calc.mppt.rating;
    dom.kpiMpptMeta.textContent = `זרם טעינה מרבי: ${fmt(calc.maxChargeA, 1)}A`;

    dom.kpiBalVal.innerHTML = `<span dir="ltr">${fmt(Math.round(calc.dailyGrossWh))} Wh</span> ליום`;
    dom.kpiBalMeta.textContent = `גיבוי בפועל: ${fmt(calc.actualAutonomyDays, 1)} ימים (${fmt(Math.round(calc.actualAutonomyHours))} שעות) בלי שמש`;

    if (calc.sim.droppedBelow) {
      dom.resultsStatus.className = 'alert alert-danger results-status';
      dom.resultsStatus.innerHTML = `<strong>לא עומד במבחן הסופה:</strong> המצבר יורד ל-${calc.sim.minReachedSoC}% — מתחת לסף המותר (${calc.sim.minSafeSoC}%). הגדילו את ימי הגיבוי או את מקדם ההתאוששות.`;
    } else if (calc.cRateExceeded) {
      dom.resultsStatus.className = 'alert alert-warn results-status';
      dom.resultsStatus.innerHTML = `<strong>עומד במבחן הסופה</strong> (מינימום ${calc.sim.minReachedSoC}%), אך זרם הטעינה גבוה מהמותר למצבר — ראו אזהרה בשלב 2.`;
    } else {
      dom.resultsStatus.className = 'alert alert-ok results-status';
      dom.resultsStatus.innerHTML = `<strong>המערכת עומדת בשבוע סופה בחורף.</strong> המצבר לא יורד מתחת ל-${calc.sim.minReachedSoC}%.`;
    }

    // BOM table
    dom.bomTag.textContent = `${calc.systemV}V ${calc.isDC ? 'DC' : 'AC'} • ${calc.chem.name}`;
    const pvWiringNote = calc.panels.count === 1
      ? `פאנל יחיד לכיוון דרום מלא בזווית ${calc.region.tilt}, ללא הצללות.`
      : calc.panels.count === 2
        ? `התקנה לדרום מלא בזווית ${calc.region.tilt}. חיבור במקביל לבקר 100V או בטור לבקר 150V.`
        : `התקנה לדרום מלא בזווית ${calc.region.tilt}. חיבור במחרוזות טוריות-מקביליות בהתאם למתח ה-Voc של הבקר.`;

    const bomRows = [
      {
        name: 'פאנלים סולאריים',
        spec: `${calc.panels.count} × פאנל מונו-קריסטלי ${calc.panels.singleW}W (סה"כ ${fmt(calc.panels.totalW)}Wp)`,
        note: pvWiringNote
      },
      {
        name: 'מצברים',
        spec: calc.bank.configText,
        note: `${calc.bank.bomNote} אוטונומיה בפועל: ~${fmt(calc.actualAutonomyDays, 1)} ימים ב-DoD ${calc.dod}%.`
      },
      {
        name: 'בקר טעינה MPPT',
        spec: `${calc.mppt.rating} (זרם טעינה מחושב: ${fmt(calc.maxChargeA, 1)}A)`,
        note: calc.mppt.note
      },
      {
        name: 'הזנת עומס',
        spec: calc.loadSupplyText,
        note: calc.loadSupplyNote
      },
      {
        name: 'הגנות וכבילה',
        spec: `מאמ"ת PV ${calc.pvBreakerA}A DC • פיוז/מאמ"ת מצבר ${calc.batBreakerA}A • מגן ברקים SPD DC${calc.bank.needsBalancer ? ' • Battery Balancer' : ''}`,
        note: `כבל פאנלים: ${calc.pvCable} | כבל מצבר–בקר נחושת: ${calc.batCable} (אורך קצר ככל הניתן).`
      }
    ];

    dom.bomBody.innerHTML = bomRows.map(r => `
      <tr>
        <td class="cell-main" style="white-space:nowrap">${r.name}</td>
        <td><span class="cell-main">${r.spec}</span><span class="cell-sub">${r.note}</span></td>
      </tr>`).join('');

    // Storm chart
    renderStormChart(calc.sim, calc.chem);
    hideChartTip();
    if (calc.sim.droppedBelow) {
      dom.stormPill.className = 'pill pill-red';
      dom.stormPill.textContent = `אזהרה: ירידה מתחת לסף (${calc.sim.minReachedSoC}%)`;
    } else {
      dom.stormPill.className = 'pill pill-green';
      dom.stormPill.textContent = `המערכת שורדת את הסופה (מינימום ${calc.sim.minReachedSoC}%)`;
    }

    // Comparison table (listeners are delegated on <tbody>, set once at boot)
    dom.compareBody.innerHTML = CHEM_IDS.map(id => {
      const row = id === state.chemistry ? calc : byChem[id];
      const isSel = id === state.chemistry;
      return `
        <tr class="${isSel ? 'is-active' : ''}" data-chem="${id}" tabindex="0" aria-label="בחר ${row.chem.name}">
          <td><span class="radio-dot" aria-hidden="true"></span><strong>${row.chem.name}</strong>${isSel ? ' <span class="pill pill-green" style="margin-inline-start:6px">נבחר</span>' : ''}</td>
          <td><span class="cell-main" dir="ltr">${fmt(row.bank.totalWh / 1000, 2)} kWh</span><span class="cell-sub" dir="ltr">${row.nominalV}V / ${fmt(row.bank.totalAh)}Ah</span></td>
          <td><span class="cell-main" dir="ltr">${fmt(row.panels.totalW)} Wp</span><span class="cell-sub" dir="ltr">${row.panels.count} × ${row.panels.singleW}W</span></td>
          <td><span class="cell-main">~${fmt(row.bank.weightKg)} ק"ג</span></td>
          <td>${row.chem.cycles}</td>
        </tr>`;
    }).join('');
  }

  // Coalesce rapid input events (slider drags fire ~60×/s) into one render per frame.
  let renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      render();
    });
  }

  /* ------------------------------------------------------------------------
     Control sync
     ------------------------------------------------------------------------ */
  // Size the big watt field to its content so the number sits right next to its "W" unit
  function fitPowerInput() {
    const len = String(dom.inputPower.value || '').length;
    dom.inputPower.style.width = `${Math.min(8, Math.max(2, len)) + 0.6}ch`;
  }

  function syncPowerControls() {
    const w = Number(state.watts);
    fitPowerInput();
    dom.livePowerBadge.textContent = `${fmtWatts(w)} W`;
    dom.freeRangeBadge.hidden = !(w > 300 || w < 10);
    dom.sliderPower.value = Math.min(300, Math.max(10, w));
    for (const c of dom.chips) c.classList.toggle('is-active', Number(c.dataset.watts) === w);
  }

  function setWatts(w, { updateInput = true } = {}) {
    state.watts = w;
    if (updateInput) dom.inputPower.value = w;
    syncPowerControls();
    scheduleRender();
  }

  function syncAdvancedSliders() {
    const chem = CHEMISTRIES[state.chemistry];
    const dod = state.dodOverride !== null ? state.dodOverride : chem.dod;
    const eff = state.effOverride !== null ? state.effOverride : defaultOverallEff(state.chemistry);
    dom.sliderDoD.value = dod;
    dom.valDoD.textContent = `${dod}%`;
    dom.sliderEff.value = eff;
    dom.valEff.textContent = `${eff}%`;
  }

  function selectChemistry(chemId) {
    if (!CHEMISTRIES[chemId]) return;
    state.chemistry = chemId;
    state.dodOverride = null;
    state.effOverride = null;
    syncAdvancedSliders();
    scheduleRender();
  }

  /* ------------------------------------------------------------------------
     Events
     ------------------------------------------------------------------------ */
  dom.inputPower.addEventListener('input', e => {
    fitPowerInput();
    const v = parseFloat(e.target.value);
    if (!isNaN(v) && v > 0) setWatts(v, { updateInput: false });
  });

  dom.sliderPower.addEventListener('input', e => setWatts(Number(e.target.value)));
  dom.btnMinus.addEventListener('click', () => setWatts(Math.max(1, Math.round((Number(state.watts) - 10) * 10) / 10)));
  dom.btnPlus.addEventListener('click', () => setWatts(Math.round((Number(state.watts) + 10) * 10) / 10));
  for (const btn of dom.chips) btn.addEventListener('click', () => setWatts(Number(btn.dataset.watts)));

  dom.chemGrid.addEventListener('click', e => {
    const card = e.target.closest('.chem-card');
    if (card) selectChemistry(card.dataset.chem);
  });

  dom.compareBody.addEventListener('click', e => {
    const tr = e.target.closest('tr[data-chem]');
    if (tr) selectChemistry(tr.dataset.chem);
  });

  dom.compareBody.addEventListener('keydown', e => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const tr = e.target.closest('tr[data-chem]');
    if (!tr) return;
    e.preventDefault();
    selectChemistry(tr.dataset.chem);
  });

  dom.selectRegion.addEventListener('change', e => {
    state.region = e.target.value;
    state.psh = REGIONS[state.region].psh;
    dom.sliderPSH.value = state.psh;
    dom.valPSH.textContent = `${state.psh.toFixed(1)} שעות`;
    scheduleRender();
  });

  dom.selectSupply.addEventListener('change', e => {
    state.supply = e.target.value;
    state.effOverride = null;
    syncAdvancedSliders();
    scheduleRender();
  });

  dom.sliderHours.addEventListener('input', e => {
    state.hours = Number(e.target.value);
    dom.valHours.textContent = `${state.hours} שעות`;
    scheduleRender();
  });

  dom.sliderAutonomy.addEventListener('input', e => {
    state.autonomy = Number(e.target.value);
    dom.valAutonomy.textContent = `${state.autonomy.toFixed(1)} ימים`;
    scheduleRender();
  });

  dom.sliderRecovery.addEventListener('input', e => {
    state.recovery = Number(e.target.value);
    dom.valRecovery.textContent = `${state.recovery.toFixed(2)}x`;
    scheduleRender();
  });

  dom.sliderPSH.addEventListener('input', e => {
    state.psh = Number(e.target.value);
    dom.valPSH.textContent = `${state.psh.toFixed(1)} שעות`;
    scheduleRender();
  });

  dom.sliderDoD.addEventListener('input', e => {
    state.dodOverride = Number(e.target.value);
    dom.valDoD.textContent = `${state.dodOverride}%`;
    scheduleRender();
  });

  dom.sliderEff.addEventListener('input', e => {
    state.effOverride = Number(e.target.value);
    dom.valEff.textContent = `${state.effOverride}%`;
    scheduleRender();
  });

  dom.btnResetOverrides.addEventListener('click', () => {
    state.dodOverride = null;
    state.effOverride = null;
    syncAdvancedSliders();
    scheduleRender();
  });

  // Chart tooltip (delegated)
  dom.stormSvg.addEventListener('pointerover', e => {
    const hit = e.target.closest('.pt-hit');
    if (hit) showChartTip(hit);
  });
  dom.stormSvg.addEventListener('pointerout', e => {
    const hit = e.target.closest('.pt-hit');
    if (hit && !hit.contains(e.relatedTarget)) hideChartTip();
  });
  dom.stormSvg.addEventListener('pointerdown', e => {
    const hit = e.target.closest('.pt-hit');
    if (hit) showChartTip(hit);
    else hideChartTip();
  });

  // Header actions
  dom.btnPrint.addEventListener('click', () => window.print());

  let toastTimer = null;
  function showToast(msg) {
    dom.toast.textContent = msg;
    dom.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => dom.toast.classList.remove('show'), 2400);
  }

  function legacyCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }

  dom.btnCopy.addEventListener('click', async () => {
    if (!currentCalc) return;
    const c = currentCalc;
    const text = [
      `מפרט מערכת סולארית Off-Grid (${fmtWatts(c.watts)}W × ${c.hours} שעות | ${c.region.name})`,
      `סוג סוללה: ${c.chem.name} | מתח מערכת: ${c.systemV}V ${c.isDC ? 'DC' : 'AC'}`,
      '--------------------------------------------------',
      `• פאנלים סולאריים: ${c.panels.count} × ${c.panels.singleW}W (סה"כ ${fmt(c.panels.totalW)}Wp) | זווית ${c.region.tilt} לדרום`,
      `• מצברים: ${c.bank.configText} | משקל משוער: ~${fmt(c.bank.weightKg)} ק"ג | אוטונומיה: ~${fmt(c.actualAutonomyDays, 1)} ימים`,
      `• בקר טעינה MPPT: ${c.mppt.rating} (זרם טעינה מרבי: ${fmt(c.maxChargeA, 1)}A)`,
      `• הזנת עומס: ${c.loadSupplyText}`,
      `• הגנות וכבילה: מאמ"ת PV ${c.pvBreakerA}A | מאמ"ת מצבר ${c.batBreakerA}A | SPD DC${c.bank.needsBalancer ? ' | Battery Balancer' : ''} | כבל מצבר ${c.batCable}`,
      '--------------------------------------------------',
      'נוצר על ידי בר פרץ'
    ].join('\n');

    let ok = false;
    if (navigator.clipboard && window.isSecureContext) {
      try { await navigator.clipboard.writeText(text); ok = true; } catch (err) { ok = false; }
    }
    if (!ok) ok = legacyCopy(text);
    showToast(ok ? 'המפרט הועתק ללוח' : 'לא ניתן להעתיק אוטומטית בדפדפן זה');
  });

  /* ------------------------------------------------------------------------
     Boot
     ------------------------------------------------------------------------ */
  buildChemistryCards();
  syncPowerControls();
  syncAdvancedSliders();
  render();
})();
