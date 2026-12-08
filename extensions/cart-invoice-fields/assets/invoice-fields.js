(function () {
  const CHECKOUT_TRIGGER_SELECTOR =
    'button[name="checkout"], input[name="checkout"], [data-checkout-button], a[href*="/checkout"]';

  const widgetControllers = new Map();

  function isValidMobileBarcode(val) {
    return /^\/[0-9A-Z+\-.]{7}$/.test((val || "").trim().toUpperCase());
  }

  function isValidCitizenCert(val) {
    return /^[A-Z]{2}\d{14}$/.test((val || "").trim().toUpperCase());
  }

  function isValidLoveCode(val) {
    return /^\d{3,7}$/.test((val || "").trim());
  }

  function isValidTaiwanUbn(raw) {
    const ubn = (raw || "").trim();
    if (!/^\d{8}$/.test(ubn)) return false;
    const weights = [1, 2, 1, 2, 1, 2, 4, 1];
    let sum = 0;
    for (let i = 0; i < 8; i++) {
      const p = Number(ubn[i]) * weights[i];
      sum += Math.floor(p / 10) + (p % 10);
    }
    return sum % 5 === 0 || (ubn[6] === "7" && (sum + 1) % 5 === 0);
  }

  function getActiveControllers() {
    const active = [];
    for (const [root, ctrl] of widgetControllers.entries()) {
      if (!root.isConnected) {
        widgetControllers.delete(root);
      } else {
        active.push(ctrl);
      }
    }
    return active;
  }

  function initWidget(root) {
    if (root.dataset.initialized === "1") return;
    root.dataset.initialized = "1";

    const proxySubpath = root.dataset.proxySubpath || "ezpay-invoice";
    const radios = root.querySelectorAll('input[type="radio"]');
    const panels = {
      personal: root.querySelector('[data-panel="personal"]'),
      company: root.querySelector('[data-panel="company"]'),
      donate: root.querySelector('[data-panel="donate"]'),
    };
    const carrierSelect = root.querySelector('[data-field="carrierType"]');
    const mobileWrap = root.querySelector('[data-carrier-input="0"]');
    const citizenWrap = root.querySelector('[data-carrier-input="1"]');
    const mobileInput = root.querySelector('[data-field="mobileBarcode"]');
    const citizenInput = root.querySelector('[data-field="citizenCert"]');
    const ubnInput = root.querySelector('[data-field="buyerUbn"]');
    const buyerNameInput = root.querySelector('[data-field="buyerName"]');
    const loveCodeInput = root.querySelector('[data-field="loveCode"]');
    const verifyBarcodeBtn = root.querySelector('[data-action="verify-barcode"]');
    const verifyLoveBtn = root.querySelector('[data-action="verify-lovecode"]');
    const quickLoveBtns = root.querySelectorAll("[data-quick-love]");

    const statusEls = {
      barcode: root.querySelector('[data-status="barcode"]'),
      citizen: root.querySelector('[data-status="citizen"]'),
      ubn: root.querySelector('[data-status="ubn"]'),
      lovecode: root.querySelector('[data-status="lovecode"]'),
      save: root.querySelector('[data-status="save"]'),
    };

    let saveTimer = null;
    let isDirty = false;
    let inFlightSync = null;
    let lastSyncedPayloadJson = "";

    function setMsg(el, text, isOk) {
      if (!el) return;
      el.textContent = text || "";
      el.classList.remove("ezpay-msg--ok", "ezpay-msg--err");
      if (text) {
        el.classList.add(isOk ? "ezpay-msg--ok" : "ezpay-msg--err");
      }
    }

    function getSelectedType() {
      for (const r of radios) {
        if (r.checked) return r.value;
      }
      return "personal";
    }

    function setSelectedType(type) {
      for (const r of radios) {
        r.checked = r.value === type;
      }
      Object.entries(panels).forEach(([k, el]) => {
        if (el) el.classList.toggle("ezpay-hidden", k !== type);
      });
    }

    function refreshCarrierInputs() {
      const ct = carrierSelect ? carrierSelect.value : "2";
      if (mobileWrap) mobileWrap.classList.toggle("ezpay-hidden", ct !== "0");
      if (citizenWrap) citizenWrap.classList.toggle("ezpay-hidden", ct !== "1");
    }

    function buildAttributesPayload() {
      const type = getSelectedType();
      const ct = carrierSelect ? carrierSelect.value : "2";
      const attrs = {
        ezpay_invoice_type: type,
        ezpay_carrier_type: "",
        ezpay_carrier_num: "",
        ezpay_love_code: "",
        ezpay_buyer_ubn: "",
        ezpay_buyer_name: "",
        ezpay_print_flag: type === "company" ? "Y" : "N",
      };

      if (type === "personal") {
        attrs.ezpay_carrier_type = ct;
        if (ct === "0" && mobileInput) {
          attrs.ezpay_carrier_num = mobileInput.value.trim().toUpperCase();
        } else if (ct === "1" && citizenInput) {
          attrs.ezpay_carrier_num = citizenInput.value.trim().toUpperCase();
        }
      } else if (type === "company") {
        attrs.ezpay_buyer_ubn = ubnInput ? ubnInput.value.trim() : "";
        attrs.ezpay_buyer_name = buyerNameInput ? buyerNameInput.value.trim() : "";
      } else if (type === "donate") {
        attrs.ezpay_love_code = loveCodeInput ? loveCodeInput.value.trim() : "";
      }

      return attrs;
    }

    async function syncCartAttributes() {
      const attributes = buildAttributesPayload();
      const payloadJson = JSON.stringify(attributes);

      const task = (async () => {
        try {
          const res = await fetch("/cart/update.js", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ attributes }),
          });
          if (res.ok) {
            lastSyncedPayloadJson = payloadJson;
            if (JSON.stringify(buildAttributesPayload()) === payloadJson) {
              isDirty = false;
            }
            setMsg(statusEls.save, "發票資訊已同步至購物車", true);
            return true;
          }
          setMsg(statusEls.save, "無法同步發票資訊，請稍後再試", false);
          return false;
        } catch {
          setMsg(statusEls.save, "無法同步發票資訊，請稍後再試", false);
          return false;
        }
      })();

      inFlightSync = task;
      try {
        return await task;
      } finally {
        if (inFlightSync === task) {
          inFlightSync = null;
        }
      }
    }

    function scheduleSync() {
      isDirty = true;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        saveTimer = null;
        void syncCartAttributes();
      }, 250);
    }

    async function flushSync() {
      clearTimeout(saveTimer);
      saveTimer = null;
      if (inFlightSync) {
        await inFlightSync;
      }
      const currentJson = JSON.stringify(buildAttributesPayload());
      if (isDirty || currentJson !== lastSyncedPayloadJson) {
        return syncCartAttributes();
      }
      return true;
    }

    function validateClientInputs() {
      const type = getSelectedType();
      if (type === "personal") {
        const ct = carrierSelect ? carrierSelect.value : "2";
        if (ct === "0") {
          const val = mobileInput ? mobileInput.value.trim().toUpperCase() : "";
          if (!isValidMobileBarcode(val)) {
            setMsg(statusEls.barcode, "請輸入正確的手機條碼（例如 /ABC.123）", false);
            return false;
          }
          setMsg(statusEls.barcode, "", true);
        } else if (ct === "1") {
          const val = citizenInput ? citizenInput.value.trim().toUpperCase() : "";
          if (!isValidCitizenCert(val)) {
            setMsg(statusEls.citizen, "自然人憑證須為 2 碼大寫英文 + 14 碼數字", false);
            return false;
          }
          setMsg(statusEls.citizen, "", true);
        }
      } else if (type === "company") {
        const ubn = ubnInput ? ubnInput.value.trim() : "";
        if (!isValidTaiwanUbn(ubn)) {
          setMsg(statusEls.ubn, "請輸入有效的 8 碼統一編號", false);
          return false;
        }
        if (buyerNameInput && !buyerNameInput.value.trim()) {
          setMsg(statusEls.ubn, "請輸入公司抬頭", false);
          return false;
        }
        setMsg(statusEls.ubn, "統一編號格式正確", true);
      } else if (type === "donate") {
        const code = loveCodeInput ? loveCodeInput.value.trim() : "";
        if (!isValidLoveCode(code)) {
          setMsg(statusEls.lovecode, "捐贈碼須為 3~7 碼純數字", false);
          return false;
        }
        setMsg(statusEls.lovecode, "", true);
      }
      return true;
    }

    radios.forEach((r) => {
      r.addEventListener("change", () => {
        setSelectedType(r.value);
        scheduleSync();
      });
    });

    if (carrierSelect) {
      carrierSelect.addEventListener("change", () => {
        refreshCarrierInputs();
        scheduleSync();
      });
    }

    [mobileInput, citizenInput, ubnInput, buyerNameInput, loveCodeInput].forEach((el) => {
      if (!el) return;
      el.addEventListener("input", () => {
        validateClientInputs();
        scheduleSync();
      });
    });

    quickLoveBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        if (loveCodeInput) {
          loveCodeInput.value = btn.dataset.quickLove || "";
          validateClientInputs();
          scheduleSync();
        }
      });
    });

    if (verifyBarcodeBtn) {
      verifyBarcodeBtn.addEventListener("click", async () => {
        const barcode = mobileInput ? mobileInput.value.trim().toUpperCase() : "";
        if (!isValidMobileBarcode(barcode)) {
          setMsg(statusEls.barcode, "手機條碼格式不正確（需為 / 開頭共 8 碼）", false);
          return;
        }
        verifyBarcodeBtn.disabled = true;
        setMsg(statusEls.barcode, "驗證中...", true);
        try {
          const res = await fetch(
            `/apps/${encodeURIComponent(proxySubpath)}/verify-barcode?barcode=${encodeURIComponent(barcode)}`,
          );
          const data = await res.json();
          setMsg(statusEls.barcode, data.message || (data.ok ? "驗證成功" : "驗證失敗"), Boolean(data.ok));
        } catch {
          setMsg(statusEls.barcode, "連線驗證服務失敗", false);
        } finally {
          verifyBarcodeBtn.disabled = false;
        }
      });
    }

    if (verifyLoveBtn) {
      verifyLoveBtn.addEventListener("click", async () => {
        const loveCode = loveCodeInput ? loveCodeInput.value.trim() : "";
        if (!isValidLoveCode(loveCode)) {
          setMsg(statusEls.lovecode, "捐贈碼須為 3~7 碼純數字", false);
          return;
        }
        verifyLoveBtn.disabled = true;
        setMsg(statusEls.lovecode, "驗證中...", true);
        try {
          const res = await fetch(
            `/apps/${encodeURIComponent(proxySubpath)}/verify-lovecode?loveCode=${encodeURIComponent(loveCode)}`,
          );
          const data = await res.json();
          setMsg(statusEls.lovecode, data.message || (data.ok ? "驗證成功" : "驗證失敗"), Boolean(data.ok));
        } catch {
          setMsg(statusEls.lovecode, "連線驗證服務失敗", false);
        } finally {
          verifyLoveBtn.disabled = false;
        }
      });
    }

    // Hydrate from existing cart attributes on load
    fetch("/cart.js")
      .then((r) => r.json())
      .then((cart) => {
        const attrs = (cart && cart.attributes) || {};
        const initType = attrs.ezpay_invoice_type || root.dataset.defaultType || "personal";
        setSelectedType(initType);
        if (carrierSelect && attrs.ezpay_carrier_type) {
          carrierSelect.value = attrs.ezpay_carrier_type;
        }
        refreshCarrierInputs();
        if (mobileInput && attrs.ezpay_carrier_type === "0" && attrs.ezpay_carrier_num) {
          mobileInput.value = attrs.ezpay_carrier_num;
        }
        if (citizenInput && attrs.ezpay_carrier_type === "1" && attrs.ezpay_carrier_num) {
          citizenInput.value = attrs.ezpay_carrier_num;
        }
        if (ubnInput && attrs.ezpay_buyer_ubn) {
          ubnInput.value = attrs.ezpay_buyer_ubn;
        }
        if (buyerNameInput && attrs.ezpay_buyer_name) {
          buyerNameInput.value = attrs.ezpay_buyer_name;
        }
        if (loveCodeInput && attrs.ezpay_love_code) {
          loveCodeInput.value = attrs.ezpay_love_code;
        }
        if (!attrs.ezpay_invoice_type) {
          scheduleSync();
        } else {
          lastSyncedPayloadJson = JSON.stringify(buildAttributesPayload());
        }
      })
      .catch(() => {
        setSelectedType(root.dataset.defaultType || "personal");
        refreshCarrierInputs();
      });

    widgetControllers.set(root, {
      validateClientInputs,
      needsSync: () =>
        isDirty ||
        Boolean(inFlightSync) ||
        JSON.stringify(buildAttributesPayload()) !== lastSyncedPayloadJson,
      flushSync,
      scrollToWidget: () =>
        root.scrollIntoView({ behavior: "smooth", block: "center" }),
    });
  }

  async function interceptCheckoutNavigation(event, triggerEl, submitForm) {
    const controllers = getActiveControllers();
    if (controllers.length === 0) return;

    const markerTarget = triggerEl || submitForm;
    if (markerTarget && markerTarget.dataset && markerTarget.dataset.ezpayBypass === "1") {
      delete markerTarget.dataset.ezpayBypass;
      return;
    }

    for (const ctrl of controllers) {
      if (!ctrl.validateClientInputs()) {
        event.preventDefault();
        event.stopPropagation();
        ctrl.scrollToWidget();
        return;
      }
    }

    const needsFlush = controllers.some((c) => c.needsSync());
    if (!needsFlush) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    const results = await Promise.all(controllers.map((c) => c.flushSync()));
    if (results.some((ok) => !ok)) {
      return;
    }

    if (markerTarget && markerTarget.dataset) {
      markerTarget.dataset.ezpayBypass = "1";
    }

    if (triggerEl && triggerEl.tagName === "A" && triggerEl.href) {
      window.location.assign(triggerEl.href);
    } else if (
      submitForm &&
      typeof submitForm.requestSubmit === "function"
    ) {
      submitForm.requestSubmit(
        triggerEl && submitForm.contains(triggerEl) ? triggerEl : undefined,
      );
    } else if (triggerEl && typeof triggerEl.click === "function") {
      triggerEl.click();
    } else if (submitForm && typeof submitForm.submit === "function") {
      submitForm.submit();
    }
  }

  // Document-level capture listeners also cover dynamic AJAX cart drawers
  document.addEventListener(
    "click",
    (event) => {
      const target = event.target;
      if (!target || typeof target.closest !== "function") return;
      const triggerEl = target.closest(CHECKOUT_TRIGGER_SELECTOR);
      if (!triggerEl) return;
      void interceptCheckoutNavigation(event, triggerEl, triggerEl.form || null);
    },
    true,
  );

  document.addEventListener(
    "submit",
    (event) => {
      const form = event.target;
      if (!form || form.tagName !== "FORM") return;
      const action = (form.getAttribute("action") || "").toLowerCase();
      const submitter = event.submitter || null;
      const isCheckoutSubmitter =
        submitter &&
        typeof submitter.matches === "function" &&
        submitter.matches(CHECKOUT_TRIGGER_SELECTOR);
      const isDirectCheckoutForm = action.includes("/checkout");
      if (!isCheckoutSubmitter && !isDirectCheckoutForm) return;
      void interceptCheckoutNavigation(event, submitter, form);
    },
    true,
  );

  function boot() {
    document.querySelectorAll('[id^="ezpay-cart-invoice-"]').forEach(initWidget);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }

  if (typeof MutationObserver === "function" && document.documentElement) {
    const observer = new MutationObserver(() => boot());
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
    });
  }
})();
