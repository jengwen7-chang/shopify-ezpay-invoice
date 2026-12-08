(function () {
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

    let saveTimer = null;
    async function syncCartAttributes() {
      const attributes = buildAttributesPayload();
      try {
        const res = await fetch("/cart/update.js", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ attributes }),
        });
        if (res.ok) {
          setMsg(statusEls.save, "發票資訊已同步至購物車", true);
        }
      } catch {
        setMsg(statusEls.save, "無法同步發票資訊，請稍後再試", false);
      }
    }

    function scheduleSync() {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(syncCartAttributes, 250);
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

    // Intercept checkout submission if fields are invalid
    const checkoutButtons = document.querySelectorAll('button[name="checkout"], a[href*="/checkout"]');
    checkoutButtons.forEach((btn) => {
      btn.addEventListener("click", async (e) => {
        if (!validateClientInputs()) {
          e.preventDefault();
          root.scrollIntoView({ behavior: "smooth", block: "center" });
          return;
        }
        await syncCartAttributes();
      });
    });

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
        }
      })
      .catch(() => {
        setSelectedType(root.dataset.defaultType || "personal");
        refreshCarrierInputs();
      });
  }

  function boot() {
    document.querySelectorAll('[id^="ezpay-cart-invoice-"]').forEach(initWidget);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
