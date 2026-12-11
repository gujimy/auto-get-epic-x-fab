/* global chrome, EpicFabCommon */

const {
  RESULT_LABELS,
  extractEpicPageState,
  extractFabPageState,
  formatResultLabel,
  isCloudflareChallengePage,
  isEpicCaptchaChallengeVisible,
  isEpicLoginPage,
  isEpicRegionBlockedDocument,
  isSafeZeroPriceContext,
  normalizeText,
  parseEpicProductEndDate,
  parseFabListingsFromDocument,
} = EpicFabCommon

const BUTTON_TEXT = {
  epicGet: ["获取", "GET"],
  epicCheckout: ["去结算", "前往结算", "CHECKOUT", "PROCEED TO CHECKOUT"],
  epicOrder: [
    "确认订单",
    "添加到库",
    "添加至库",
    "加入库",
    "ADD TO LIBRARY",
    "CONFIRM ORDER",
    "完成订单",
    "COMPLETE ORDER",
    "提交订单",
    "PLACE ORDER",
    "确认购买",
    "ORDER NOW",
    "下单",
    "ACCEPT",
    "接受",
    "同意",
    "继续",
  ],
  epicOwned: ["已在库中", "在库中", "已拥有", "IN LIBRARY", "OWNED"],
  fabBuyNow: ["立即购买", "BUY NOW"],
  fabAddToLibrary: ["ADD TO LIBRARY", "添加到库", "添加至库", "加入库"],
  fabAddToCart: ["添加至购物车", "ADD TO CART"],
  fabCheckout: [
    "去结算",
    "前往结算",
    "PROCEED TO CHECKOUT",
    "GO TO CHECKOUT",
    "CHECKOUT",
    "查看购物车",
    "VIEW CART",
    "购物车",
  ],
  fabOrder: [
    "确认订单",
    "CONFIRM ORDER",
    "完成订单",
    "COMPLETE ORDER",
    "提交订单",
    "PLACE ORDER",
    "确认购买",
    "完成购买",
    "COMPLETE PURCHASE",
    "下单",
  ],
  fabOwned: ["在库中", "SAVED IN MY LIBRARY", "已保存到我的库"],
}

const SUCCESS_PATTERNS = [
  "ORDER CONFIRMED",
  "ORDER COMPLETE",
  "THANK YOU FOR YOUR ORDER",
  "THANKS FOR YOUR ORDER",
  "购买成功",
  "订单已完成",
  "订单确认",
  "确认成功",
  "感谢您的购买",
  "谢谢您的购买",
  "领取成功",
]

const EPIC_CHECKOUT_SELECTORS = {
  confirmContainer: [
    ".payment-confirm-container",
    ".payment-order-confirm",
    ".payment-order-confirm__btn",
  ],
  confirmButton: [
    "button.payment-order-confirm__btn",
    ".payment-order-confirm button.payment-btn--primary",
    ".payment-confirm-container button.payment-btn--primary",
    "button.payment-btn--primary",
  ],
}

const EPIC_PURCHASE_SELECTORS = {
  // 旧前端（egs-v1）用的稳定 data-testid，保留兼容。
  ctaButton: 'button[data-testid="purchase-cta-button"]',
}

// Epic 新前端（egs-v2）不再输出 data-testid，CTA 使用 Vite CSS Modules
// 生成形如 `_sidebarBuyButton_96vuv_33` 的类名。
// 其中 `_sidebarBuyButton_` 是开发者手写的语义前缀，哈希变化不影响匹配，
// 因此按前缀定位比写死哈希更稳。
const EPIC_CSS_MODULE_PREFIX = {
  sidebarBuyButton: "_sidebarBuyButton_",
}

// Epic 新版页内快捷购买（quick purchase）走「全屏 Modal + 同源 iframe」，
// iframe 地址为 /checkout?purchaseToken=...#/free-checkout。
// 由于与顶层同源，content script 可以直接访问并操作其中的按钮。
const EPIC_QUICK_PURCHASE_SELECTORS = {
  checkoutFrame: 'iframe[src*="/checkout"]',
  captchaChallenge: '[id^="h_captcha_challenge_"]',
  captchaCheckbox: '[id^="h_captcha_checkbox_"]',
  dialog: '[role="dialog"], [data-testid="content-gate"]',
}

// /checkout iframe 内「添加到库」的候选文案。
const EPIC_CHECKOUT_ADD_TO_LIBRARY = [
  "添加到库",
  "添加至库",
  "加入库",
  "ADD TO LIBRARY",
]

const HOSTED_PAYMENT_SELECTORS = {
  confirmContainer: [
    ".payment-confirm-container",
    ".payment-order-confirm",
    ".payment-order-confirm__btn",
    "#purchase-app .payment-confirm-container",
  ],
  confirmButton: [
    "button.payment-order-confirm__btn",
    ".payment-order-confirm button.payment-btn--primary",
    ".payment-confirm-container button.payment-btn--primary",
    "#purchase-app .payment-order-confirm__btn",
    "#purchase-app button.payment-btn--primary",
  ],
}

const FAB_SUCCESS_SELECTORS = {
  heading: [
    "SAVED IN MY LIBRARY",
    "已保存到我的库",
    "ADDED TO LIBRARY",
    "ADDED TO MY LIBRARY",
    "已添加到库",
    "已添加到我的库",
  ],
  followUp: [
    "VIEW IN MY LIBRARY",
    "VIEW IN LAUNCHER",
    "查看我的库",
    "在启动器中查看",
    "VIEW IN LIBRARY",
    "IN MY LIBRARY",
  ],
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  handleMessage(message)
    .then((result) => sendResponse(result))
    .catch((error) =>
      sendResponse({
        status: "error",
        label: RESULT_LABELS.error,
        message: error && error.message ? error.message : String(error),
        url: location.href,
      }),
    )

  return true
})

async function handleMessage(message) {
  switch (message && message.type) {
    case "scan-fab-listings":
      if (isCloudflareChallengePage(document)) {
        return {
          status: "challenge-required",
          label: RESULT_LABELS["challenge-required"],
          message: "Fab 当前出现 Cloudflare 验证",
          url: location.href,
          items: [],
          keepTabOpen: true,
        }
      }

      return {
        status: "ok",
        items: parseFabListingsFromDocument(document),
      }
    case "automation-step":
      return await handleAutomationStep(message)
    default:
      return {
        status: "unknown",
        label: RESULT_LABELS.unknown,
        message: "未知消息类型",
        url: location.href,
      }
  }
}

async function handleAutomationStep(message) {
  const step = Number.isFinite(Number(message && message.step))
    ? Number(message.step)
    : -1
  const debugBefore = collectAutomationDebug(message && message.site, step)

  let response
  if (message.site === "epic") {
    response = await handleEpicStep(message)
  } else if (message.site === "fab") {
    response = await handleFabStep(message)
  } else {
    response = {
      status: "needs-manual",
      label: RESULT_LABELS["needs-manual"],
      message: "不支持的站点",
      url: location.href,
    }
  }

  return {
    ...response,
    debug: {
      step,
      before: debugBefore,
      after: collectAutomationDebug(message && message.site, step),
    },
  }
}

async function handleEpicStep({ mode }) {
  const pageEndDate = parseEpicProductEndDate(document)

  // 区域限制必须最先判断，否则会在结算页循环等待「添加到库」按钮直到步数上限，
  // 最终落到「需要人工确认」。新版区域提示位于同源 /checkout iframe 内。
  if (isEpicRegionBlocked()) {
    return result("region-blocked", "本产品在你所在区域不可用，无法领取", 0, {
      pageEndDate,
    })
  }

  // 当 content script 被注入到 /checkout iframe 自身时，
  // 该 frame 就是结算页，应优先处理，避免误走到「点获取」分支。
  // 必须放在 Cloudflare / captcha 判定之前。
  if (mode === "claim" && isEpicCheckoutDocumentSelf()) {
    return await trySubmitEpicCheckoutSelf(pageEndDate)
  }

  if (isCloudflareChallengePage(document)) {
    return result(
      "challenge-required",
      "Epic 当前出现 Cloudflare 验证，请手动完成后重试",
      0,
      { keepTabOpen: true, pageEndDate },
    )
  }

  // Epic 新版快捷购买会在点击「获取」后弹出 hCaptcha，
  // 需要人工完成。命中即停下并保留标签页，等待主人处理。
  if (isEpicCaptchaChallengeVisible(document)) {
    return result(
      "challenge-required",
      "Epic 快捷购买需要完成 hCaptcha 验证，请手动完成后继续",
      0,
      { keepTabOpen: true, pageEndDate },
    )
  }

  if (hasSuccessState()) {
    return result("claimed", "检测到 Epic 订单已完成", 0, { pageEndDate })
  }

  if (isEpicLoginPage(location.href)) {
    return result("login-required", "需要先登录 Epic 账号", 0, {
      keepTabOpen: true,
      pageEndDate,
    })
  }

  const epicPurchaseButton = getEpicPurchaseCtaButton()
  if (isEpicOwnedPurchaseButton(epicPurchaseButton)) {
    return result("already-owned", "检测到 Epic 按钮已显示已在库中", 0, {
      pageEndDate,
    })
  }

  const state = extractEpicPageState(document)
  if (state === "already-owned") {
    return result("already-owned", "检测到该游戏已在库中", 0, { pageEndDate })
  }

  if (mode === "inspect" && state === "claimable") {
    return result("claimable", "检测到当前可领取", 0, { pageEndDate })
  }

  if (hasVisibleMatch(BUTTON_TEXT.epicOwned)) {
    return result("already-owned", "检测到按钮已显示在库中", 0, {
      pageEndDate,
    })
  }

  if (mode === "claim" && getEpicCheckoutFrame()) {
    const checkoutResult = await trySubmitEpicCheckout(pageEndDate)
    if (checkoutResult) {
      return checkoutResult
    }
  }

  if (mode === "claim" && isHostedPaymentCheckoutPage()) {
    const orderResult = await trySubmitEpicOrder(pageEndDate)
    if (orderResult) {
      return orderResult
    }
  }

  if (mode === "claim" && clickEpicGetButton(epicPurchaseButton)) {
    return result("navigating", "已点击 Epic 获取按钮", 1400, { pageEndDate })
  }

  if (mode === "claim" && clickFirstButton(BUTTON_TEXT.epicGet)) {
    return result("navigating", "已点击 Epic 获取按钮", 1400, { pageEndDate })
  }

  if (mode === "claim") {
    if (isHostedPaymentLoadingState()) {
      return result(
        "navigating",
        "Epic 订单页仍在加载，等待下订单按钮出现",
        1500,
        { pageEndDate },
      )
    }

    const orderResult = await trySubmitEpicOrder(pageEndDate)
    if (orderResult) {
      return orderResult
    }

    if (hasEpicActivePurchaseFlow()) {
      return result(
        "navigating",
        "Epic 购买流程进行中，等待订单完成",
        1500,
        { pageEndDate },
      )
    }
  }

  if (state === "claimable") {
    return result("claimable", "页面可领取，但未进入自动提交阶段", 0, {
      pageEndDate,
    })
  }

  return result("needs-manual", "未识别到 Epic 可自动操作按钮", 0, {
    pageEndDate,
  })
}

// 区域受限可能出现在三个位置：
// 1) 旧版 /purchase/blocked 页面
// 2) 当前 document 自身（内容脚本被注入到 /checkout iframe 时）
// 3) 顶层的同源 /checkout 或 /purchase iframe
function isEpicRegionBlocked() {
  if (/\/purchase\/blocked/iu.test(location.href)) {
    return true
  }

  if (isEpicRegionBlockedDocument(document)) {
    return true
  }

  if (document.querySelector(".payment-blocked")) {
    return true
  }

  const frames = Array.from(
    document.querySelectorAll(
      'iframe[src*="/checkout"], iframe[src*="/purchase"]',
    ),
  )

  for (const frame of frames) {
    try {
      const frameDocument = frame.contentDocument
      if (
        frameDocument &&
        (isEpicRegionBlockedDocument(frameDocument) ||
          frameDocument.querySelector(".payment-blocked"))
      ) {
        return true
      }
    } catch (_error) {
      // 跨域 iframe 读不到，交给注入到该 frame 的内容脚本处理。
    }
  }

  return false
}

// 处理新版快捷购买的 /checkout iframe。
// 返回 null 表示无法继续（交给后续通用分支兜底）。
async function trySubmitEpicCheckout(pageEndDate) {
  // 结算页在 iframe 内，顶层看不到零价文案，
  // 因此这里不做零价校验，而是校验 iframe 自身的免费结算特征。
  if (!isEpicCheckoutReady()) {
    return result(
      "navigating",
      "Epic 结算页仍在加载，等待添加到库按钮出现",
      1500,
      { pageEndDate },
    )
  }

  ensureCheckoutCheckboxesChecked()

  if (clickEpicCheckoutAddToLibrary()) {
    return result("navigating", "已点击 Epic 添加到库按钮", 1800, {
      pageEndDate,
    })
  }

  return result(
    "navigating",
    "Epic 结算页已打开，等待添加到库按钮可点击",
    1200,
    { pageEndDate },
  )
}

// 当 content script 恰好被注入到 /checkout iframe 自身时，
// 该 frame 的 document 就是结算页，可以直接操作。
function isEpicCheckoutDocumentSelf() {
  if (!/^\/(?:[a-z-]{2,10}\/)?checkout\b/iu.test(location.pathname)) {
    return false
  }

  return Boolean(document.body && isEpicCheckoutDocumentReady(document))
}

function isEpicCheckoutDocumentReady(checkoutDocument) {
  const text = normalizeText(checkoutDocument.body && checkoutDocument.body.innerText)
  return /这是免费内容|FREE CONTENT|THIS IS FREE|添加到库|ADD TO LIBRARY/iu.test(text)
}

async function trySubmitEpicCheckoutSelf(pageEndDate) {
  if (!isEpicCheckoutDocumentReady(document)) {
    return result(
      "navigating",
      "Epic 结算页仍在加载，等待添加到库按钮出现",
      1500,
      { pageEndDate },
    )
  }

  ensureAllCheckboxesChecked()

  const button = findEpicCheckoutButton(document, EPIC_CHECKOUT_ADD_TO_LIBRARY)
  if (clickElementRobust(button)) {
    return result("navigating", "已点击 Epic 添加到库按钮", 1800, {
      pageEndDate,
    })
  }

  return result(
    "navigating",
    "Epic 结算页已打开，等待添加到库按钮可点击",
    1200,
    { pageEndDate },
  )
}

function ensureCheckoutCheckboxesChecked() {
  const checkoutDocument = getEpicCheckoutDocument()
  if (!checkoutDocument) {
    return
  }

  const checkboxes = Array.from(
    checkoutDocument.querySelectorAll('input[type="checkbox"]'),
  )

  for (const checkbox of checkboxes) {
    if (!checkbox.checked) {
      checkbox.click()
    }
  }
}

async function trySubmitEpicOrder(pageEndDate) {
  if (isHostedPaymentCheckoutPage() && !shouldAttemptOrderSubmission()) {
    return result(
      "needs-manual",
      "已进入 Epic 结算页，但未确认零价订单，停止自动提交",
      0,
      { pageEndDate },
    )
  }

  if (!shouldAttemptEpicOrderSubmission()) {
    return null
  }

  ensureAllCheckboxesChecked()

  if (await clickHostedPaymentConfirmButton()) {
    return result("navigating", "已点击 Epic 托管结算页 Place Order 按钮", 1800, {
      pageEndDate,
    })
  }

  if (clickFirstButton(BUTTON_TEXT.epicCheckout)) {
    return result("navigating", "已点击 Epic 去结算按钮", 1600, { pageEndDate })
  }

  if (clickFirstKnownSelector(EPIC_CHECKOUT_SELECTORS.confirmButton)) {
    return result("navigating", "已点击 Epic Place Order 按钮", 1800, {
      pageEndDate,
    })
  }

  if (clickFirstButton(BUTTON_TEXT.epicOrder)) {
    return result("navigating", "已点击 Epic 确认订单按钮", 1800, { pageEndDate })
  }

  if (isHostedPaymentCheckoutPage()) {
    return result(
      "navigating",
      "已进入 Epic 托管结算页，等待 Place Order 按钮可点击",
      1200,
      { pageEndDate },
    )
  }

  return null
}

async function handleFabStep({ mode }) {
  if (isCloudflareChallengePage(document)) {
    return result(
      "challenge-required",
      "Fab 当前出现 Cloudflare 验证，请手动完成后重试",
      0,
      { keepTabOpen: true },
    )
  }

  if (hasFabSuccessState()) {
    return result("claimed", "检测到 Fab 资产已成功保存到 My Library")
  }

  if (hasSuccessState()) {
    return result("claimed", "检测到 Fab 订单已完成")
  }

  if (isEpicLoginPage(location.href)) {
    return result("login-required", "需要先完成 Epic/Fab 登录授权", 0, {
      keepTabOpen: true,
    })
  }

  const state = extractFabPageState(document)
  if (state === "already-owned") {
    return result("already-owned", "检测到 Fab 资产已在库中")
  }

  if (mode === "inspect" && state === "claimable") {
    return result("claimable", "检测到 Fab 当前可领取")
  }

  if (hasVisibleMatch(BUTTON_TEXT.fabOwned)) {
    return result("already-owned", "检测到 Fab 页面显示已在库中")
  }

  if (mode === "claim") {
    if (isHostedPaymentLoadingState()) {
      return result(
        "navigating",
        "Fab 订单页仍在加载，等待 Place Order 按钮出现",
        1500,
      )
    }

    if (isHostedPaymentCheckoutPage()) {
      if (isFabCaptchaChallengePage()) {
        return result(
          "challenge-required",
          "Fab 免费领取页出现 hCaptcha 验证，请手动完成后重试",
          0,
          { keepTabOpen: true },
        )
      }

      if (!shouldAttemptOrderSubmission()) {
        return result(
          "needs-manual",
          "已进入 Fab 结算页，但未确认零价订单，停止自动提交",
        )
      }

      ensureAllCheckboxesChecked()

      if (clickFabAddToLibraryButton()) {
        return result("navigating", "已点击 Fab Add to library 按钮", 1800)
      }

      if (await clickHostedPaymentConfirmButton()) {
        return result("navigating", "已点击 Fab 托管结算页 Place Order 按钮", 1800)
      }

      return result(
        "navigating",
        "已进入 Fab 免费领取页，等待 Add to library 按钮可点击",
        1200,
      )
    }

    if (clickFirstButton(BUTTON_TEXT.fabBuyNow)) {
      return result("navigating", "已点击 Fab 立即购买按钮", 1600)
    }

    if (clickFabAddToLibraryButton()) {
      return result("navigating", "已点击 Fab Add to library 按钮", 1600)
    }

    if (clickFirstButton(BUTTON_TEXT.fabAddToCart)) {
      return result("navigating", "已点击 Fab 加入购物车按钮", 1600)
    }

    if (shouldAttemptOrderSubmission()) {
      ensureAllCheckboxesChecked()

      if (clickFirstButton(BUTTON_TEXT.fabCheckout)) {
        return result("navigating", "已点击 Fab 去结算按钮", 1600)
      }

      if (clickFirstButton(BUTTON_TEXT.fabOrder)) {
        return result("navigating", "已点击 Fab 确认订单按钮", 1800)
      }
    }

    if (hasFabActivePurchaseFlow()) {
      return result(
        "navigating",
        "Fab 购买流程进行中，等待订单完成",
        1500,
      )
    }
  }

  if (state === "claimable") {
    return result("claimable", "Fab 页面可领取，但需要进一步确认")
  }

  return result("needs-manual", "未识别到 Fab 可自动操作按钮")
}

function clickFirstButton(candidates) {
  const button = findFirstClickableButton(candidates)
  if (!button) {
    return false
  }

  return clickElementRobust(button)
}

function clickFirstKnownSelector(selectors) {
  const element = findFirstKnownSelector(selectors)
  if (!element) {
    return false
  }

  return clickElementRobust(element)
}

async function clickHostedPaymentConfirmButton() {
  if (clickFirstKnownSelector(HOSTED_PAYMENT_SELECTORS.confirmButton)) {
    return true
  }

  const delayedButton = await waitForActionableSelector(
    HOSTED_PAYMENT_SELECTORS.confirmButton,
    8000,
    250,
  )

  if (!delayedButton) {
    return false
  }

  return clickElementRobust(delayedButton)
}

function clickEpicGetButton(epicPurchaseButton) {
  if (!isElementActionable(epicPurchaseButton)) {
    return false
  }

  const text = getButtonText(epicPurchaseButton)
  if (!textMatchesCandidates(text, BUTTON_TEXT.epicGet)) {
    return false
  }

  return clickElementRobust(epicPurchaseButton)
}

function clickFabAddToLibraryButton() {
  if (clickFirstButton(BUTTON_TEXT.fabAddToLibrary)) {
    return true
  }

  const labelNode = findFirstTextNode(
    BUTTON_TEXT.fabAddToLibrary,
    "button span, button div, .eds-button__label",
  )
  const button = labelNode && labelNode.closest
    ? labelNode.closest('button, a, [role="button"]')
    : null

  return clickElementRobust(button)
}

function hasVisibleMatch(candidates) {
  return Boolean(findFirstClickableButton(candidates))
}

function getEpicPurchaseCtaButton() {
  // 旧前端：优先用 data-testid。
  const legacyButton = document.querySelector(EPIC_PURCHASE_SELECTORS.ctaButton)
  if (legacyButton) {
    return legacyButton
  }

  return findEpicCssModuleButton(EPIC_CSS_MODULE_PREFIX.sidebarBuyButton)
}

// 按 CSS Modules 语义前缀查找按钮。
// 类名格式为 `_sidebarBuyButton_<hash>_<index>`，
// 用 classList 逐项 startsWith 判断，避免拼接属性选择器时被哈希干扰。
function findEpicCssModuleButton(prefix) {
  const buttons = Array.from(document.querySelectorAll("button"))
  for (const button of buttons) {
    if (hasCssModuleClassPrefix(button, prefix)) {
      return button
    }
  }

  return null
}

function hasCssModuleClassPrefix(element, prefix) {
  const classList = element && element.classList
  if (!classList || !prefix) {
    return false
  }

  for (const className of classList) {
    if (className.startsWith(prefix)) {
      return true
    }
  }

  return false
}

function isEpicOwnedPurchaseButton(button) {
  if (!button || !button.disabled) {
    return false
  }

  const text = getButtonText(button)
  return textMatchesCandidates(text, BUTTON_TEXT.epicOwned)
}

function textMatchesCandidates(text, candidates) {
  const normalizedText = normalizeText(text).toUpperCase()
  if (!normalizedText) {
    return false
  }

  return (candidates || []).some((candidate) => {
    const normalizedCandidate = normalizeText(candidate).toUpperCase()
    return normalizedCandidate
      ? normalizedText === normalizedCandidate || normalizedText.includes(normalizedCandidate)
      : false
  })
}

function findFirstKnownSelector(selectors) {
  for (const selector of selectors || []) {
    const element = document.querySelector(selector)
    if (isElementActionable(element)) {
      return element
    }
  }

  return null
}

function findFirstClickableButton(candidates) {
  const buttons = Array.from(
    document.querySelectorAll(
      'button, a, input[type="submit"], input[type="button"]',
    ),
  )
  const matches = []

  for (const button of buttons) {
    const text = getButtonText(button)

    if (!text) {
      continue
    }

    if (!isElementActionable(button)) {
      continue
    }

    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = normalizeText(candidates[index]).toUpperCase()
      if (!candidate) {
        continue
      }

      if (text === candidate || text.includes(candidate)) {
        matches.push({
          button,
          index,
          exact: text === candidate ? 1 : 0,
          length: text.length,
        })
        break
      }
    }
  }

  matches.sort((left, right) => {
    if (right.exact !== left.exact) {
      return right.exact - left.exact
    }

    if (left.index !== right.index) {
      return left.index - right.index
    }

    return left.length - right.length
  })

  return matches[0] ? matches[0].button : null
}

function ensureAllCheckboxesChecked() {
  const checkboxes = Array.from(
    document.querySelectorAll('input[type="checkbox"]'),
  )

  for (const checkbox of checkboxes) {
    if (!checkbox.checked) {
      checkbox.click()
    }
  }
}

function getButtonText(button) {
  return normalizeText(
    button.innerText ||
      button.textContent ||
      button.value ||
      button.getAttribute("aria-label"),
  ).toUpperCase()
}

function isElementActionable(element) {
  if (!element) {
    return false
  }

  if (element.disabled) {
    return false
  }

  if (element.getAttribute && element.getAttribute("aria-disabled") === "true") {
    return false
  }

  const style =
    typeof window !== "undefined" && typeof window.getComputedStyle === "function"
      ? window.getComputedStyle(element)
      : null

  if (
    style &&
    (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.pointerEvents === "none"
    )
  ) {
    return false
  }

  const rects = typeof element.getClientRects === "function"
    ? element.getClientRects()
    : null
  const hasBox =
    Boolean(rects && rects.length) ||
    element.offsetWidth > 0 ||
    element.offsetHeight > 0

  return hasBox
}

function clickElementRobust(element) {
  if (!isElementActionable(element)) {
    return false
  }

  if (typeof element.scrollIntoView === "function") {
    element.scrollIntoView({
      block: "center",
      inline: "center",
      behavior: "auto",
    })
  }

  if (typeof element.focus === "function") {
    element.focus({
      preventScroll: true,
    })
  }

  dispatchPointerSequence(element)
  element.click()
  return true
}

function hasSuccessState() {
  const text = normalizeText(document.body && document.body.innerText).toUpperCase()
  return SUCCESS_PATTERNS.some((pattern) =>
    text.includes(normalizeText(pattern).toUpperCase()),
  )
}

function hasFabSuccessState() {
  const headingNode = findNodeByText(FAB_SUCCESS_SELECTORS.heading, "h1, h2, h3")
  if (headingNode) {
    const successContainer =
      headingNode.closest(".fabkit-Surface-root, .fabkit-Stack-root, section, article, div") ||
      headingNode.parentElement
    const containerText = normalizeText(successContainer && successContainer.textContent).toUpperCase()
    const hasSuccessIcon = Boolean(
      successContainer &&
        successContainer.querySelector(
          ".edsicon-check-circle, .edsicon-check-circle-filled",
        ),
    )
    const hasFollowUpAction = FAB_SUCCESS_SELECTORS.followUp.some((pattern) =>
      containerText.includes(normalizeText(pattern).toUpperCase()),
    )

    if (hasSuccessIcon || hasFollowUpAction) {
      return true
    }
  }

  return false
}

function shouldAttemptOrderSubmission() {
  return isSafeZeroPriceContext(document)
}

function shouldAttemptEpicOrderSubmission() {
  return shouldAttemptOrderSubmission()
}

function isHostedPaymentCheckoutPage() {
  if (findFirstKnownSelector(HOSTED_PAYMENT_SELECTORS.confirmContainer)) {
    return true
  }

  if (hasFabPaymentFrame()) {
    return true
  }

  // Epic 新版页内快捷购买弹层：出现 hCaptcha 或 /checkout iframe 即视为已进入结算流程。
  if (isEpicQuickPurchaseOverlayPresent()) {
    return true
  }

  // 结算页自身（/checkout iframe 或顶层直接打开 /checkout）。
  if (isEpicCheckoutDocumentSelf()) {
    return true
  }

  const text = normalizeText(document.body && document.body.innerText)
  return /REVIEW AND PLACE ORDER|ORDER SUMMARY|PLACE ORDER|CHECKOUT|ADD TO LIBRARY|THIS IS FREE/iu.test(text)
}

function isEpicQuickPurchaseOverlayPresent() {
  if (getEpicCheckoutFrame()) {
    return true
  }

  return Boolean(
    document.querySelector(EPIC_QUICK_PURCHASE_SELECTORS.captchaChallenge) ||
      document.querySelector(EPIC_QUICK_PURCHASE_SELECTORS.captchaCheckbox),
  )
}

// 取回同源的 /checkout iframe。跨域时返回 null 交给调用方降级处理。
function getEpicCheckoutFrame() {
  const frame = document.querySelector(EPIC_QUICK_PURCHASE_SELECTORS.checkoutFrame)
  if (!frame) {
    return null
  }

  try {
    return frame.contentDocument ? frame : null
  } catch (_error) {
    return null
  }
}

function getEpicCheckoutDocument() {
  const frame = getEpicCheckoutFrame()
  return frame ? frame.contentDocument : null
}

// 在 /checkout iframe 内点击「添加到库」。
// 新版前端不输出 data-testid，只能按可见文案定位。
function clickEpicCheckoutAddToLibrary() {
  const checkoutDocument = getEpicCheckoutDocument()
  if (!checkoutDocument) {
    return false
  }

  const button = findEpicCheckoutButton(
    checkoutDocument,
    EPIC_CHECKOUT_ADD_TO_LIBRARY,
  )

  return clickElementRobust(button)
}

function findEpicCheckoutButton(checkoutDocument, candidates) {
  const nodes = Array.from(
    checkoutDocument.querySelectorAll(
      'button, a, input[type="submit"], input[type="button"]',
    ),
  )
  const matches = []

  for (const node of nodes) {
    const text = getButtonText(node)
    if (!text || !isElementActionable(node)) {
      continue
    }

    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = normalizeText(candidates[index]).toUpperCase()
      if (!candidate) {
        continue
      }

      if (text === candidate || text.includes(candidate)) {
        matches.push({
          node,
          index,
          exact: text === candidate ? 1 : 0,
          length: text.length,
        })
        break
      }
    }
  }

  // 与顶层按钮一致：优先精确匹配，其次按候选顺序，最后取较短的文案，
  // 避免命中「最终用户许可协议」这类更长的干扰按钮。
  matches.sort((left, right) => {
    if (right.exact !== left.exact) {
      return right.exact - left.exact
    }

    if (left.index !== right.index) {
      return left.index - right.index
    }

    return left.length - right.length
  })

  return matches[0] ? matches[0].node : null
}

// /checkout iframe 是否已经加载到可提交状态。
// 用「这是免费内容」等零价文案判断，避免在加载中误判。
function isEpicCheckoutReady() {
  const checkoutDocument = getEpicCheckoutDocument()
  if (!checkoutDocument || !checkoutDocument.body) {
    return false
  }

  return isEpicCheckoutDocumentReady(checkoutDocument)
}

function isHostedPaymentLoadingState() {
  if (
    document.querySelector("#purchaseAppContainer") ||
    document.querySelector("#purchase-app")
  ) {
    const text = normalizeText(document.body && document.body.innerText)
    if (/LOADING YOUR ORDER|加载.*订单|正在加载/iu.test(text)) {
      return true
    }

    const loadingContainer = document.querySelector("#loadingContainer")
    if (
      loadingContainer &&
      loadingContainer.style &&
      loadingContainer.style.display !== "none"
    ) {
      return true
    }
  }

  return false
}

function hasFabActivePurchaseFlow() {
  if (
    /[?&]purchaseToken=/iu.test(location.href) ||
    /[?&]quickBuyOfferId=/iu.test(location.href) ||
    /\/payment\/web\/purchase/iu.test(location.href)
  ) {
    return true
  }

  if (
    document.querySelector('iframe[src*="/payment/web/purchase"]') ||
    document.querySelector("#purchase-app") ||
    document.querySelector("#purchaseAppContainer") ||
    document.querySelector(".payment-confirm-container") ||
    document.querySelector(".payment-order-confirm")
  ) {
    return true
  }

  return false
}

function isFabCaptchaChallengePage() {
  const challengeNodes = Array.from(
    document.querySelectorAll(
      'iframe[src*="hcaptcha.com"], [id*="h_captcha" i], [class*="h-captcha" i]',
    ),
  )

  return challengeNodes.some((node) => {
    const style = typeof window.getComputedStyle === "function"
      ? window.getComputedStyle(node)
      : null
    const rect = typeof node.getBoundingClientRect === "function"
      ? node.getBoundingClientRect()
      : { width: 0, height: 0 }

    return Boolean(
      rect.width >= 80 &&
        rect.height >= 80 &&
        (!style || (style.display !== "none" && style.visibility !== "hidden")),
    )
  })
}

function hasFabPaymentFrame() {
  return Boolean(document.querySelector('iframe[src*="/payment/web/purchase"]'))
}

function hasEpicActivePurchaseFlow() {
  if (
    /\/purchase(?:\/|$|\?)/iu.test(location.href) ||
    /[?&]offers=/iu.test(location.href) ||
    /[?&]showNavigation=true/iu.test(location.href) ||
    /[?&]purchaseToken=/iu.test(location.href) ||
    /^\/(?:[a-z-]{2,10}\/)?checkout\b/iu.test(location.pathname)
  ) {
    return true
  }

  // 新版快捷购买：顶层 URL 不变，结算在 /checkout 同源 iframe 内。
  if (getEpicCheckoutFrame()) {
    return true
  }

  if (
    document.querySelector("#purchase-app") ||
    document.querySelector("#purchaseAppContainer") ||
    document.querySelector(".payment-confirm-container") ||
    document.querySelector(".payment-order-confirm") ||
    document.querySelector('iframe[src*="/purchase"]')
  ) {
    return true
  }

  return false
}

function result(status, message, delayMs, extra) {
  return {
    status,
    label: formatResultLabel(status),
    message,
    delayMs: delayMs || 0,
    url: location.href,
    ...(extra || {}),
  }
}

function findNodeByText(patterns, selector) {
  const nodes = Array.from(document.querySelectorAll(selector || "*"))
  for (const node of nodes) {
    const text = normalizeText(node.textContent).toUpperCase()
    if (!text) {
      continue
    }

    const matched = (patterns || []).some((pattern) =>
      text.includes(normalizeText(pattern).toUpperCase()),
    )

    if (matched) {
      return node
    }
  }

  return null
}

function findFirstTextNode(patterns, selector) {
  const nodes = Array.from(document.querySelectorAll(selector || "*"))
  for (const node of nodes) {
    const text = normalizeText(node.textContent).toUpperCase()
    if (textMatchesCandidates(text, patterns)) {
      return node
    }
  }

  return null
}

async function waitForActionableSelector(selectors, timeoutMs, intervalMs) {
  const startedAt = Date.now()

  while (Date.now() - startedAt < timeoutMs) {
    const element = findFirstKnownSelector(selectors)
    if (element) {
      return element
    }

    await sleep(intervalMs)
  }

  return null
}

function dispatchPointerSequence(element) {
  const rect = typeof element.getBoundingClientRect === "function"
    ? element.getBoundingClientRect()
    : { left: 0, top: 0, width: 0, height: 0 }
  const clientX = rect.left + Math.max(1, rect.width / 2)
  const clientY = rect.top + Math.max(1, rect.height / 2)

  for (const eventName of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
    element.dispatchEvent(
      new MouseEvent(eventName, {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX,
        clientY,
      }),
    )
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

function collectAutomationDebug(site, step) {
  const pageText = normalizeText(document.body && document.body.innerText)
  return {
    site: site || "unknown",
    step,
    url: location.href,
    title: normalizeText(document.title),
    loading: isHostedPaymentLoadingState(),
    checkout: isHostedPaymentCheckoutPage(),
    fabPaymentFrame: site === "fab" ? hasFabPaymentFrame() : false,
    fabCaptcha: site === "fab" ? isFabCaptchaChallengePage() : false,
    hasFabSuccess: site === "fab" ? hasFabSuccessState() : false,
    hasGenericSuccess: hasSuccessState(),
    hostedConfirmButton: getButtonSnapshotBySelectors(HOSTED_PAYMENT_SELECTORS.confirmButton),
    epicCtaButton: getButtonSnapshotBySelectors([EPIC_PURCHASE_SELECTORS.ctaButton]),
    epicQuickBuyButton: getEpicQuickBuyButtonSnapshot(),
    epicCaptcha: isEpicCaptchaChallengeVisible(document),
    epicQuickPurchaseOverlay: isEpicQuickPurchaseOverlayPresent(),
    epicRegionBlocked: site === "epic" ? isEpicRegionBlocked() : false,
    matchedFabOrderButtons: listMatchedButtons(BUTTON_TEXT.fabOrder),
    matchedEpicOrderButtons: listMatchedButtons(BUTTON_TEXT.epicOrder),
    pageTextHint: normalizeText(pageText).slice(0, 200),
  }
}

function getButtonSnapshotBySelectors(selectors) {
  for (const selector of selectors || []) {
    const element = document.querySelector(selector)
    if (!element) {
      continue
    }

    return {
      selector,
      text: getButtonText(element),
      disabled: Boolean(element.disabled),
      ariaDisabled: element.getAttribute
        ? element.getAttribute("aria-disabled")
        : null,
      actionable: isElementActionable(element),
    }
  }

  return null
}

// 新版前端的 CTA 没有 data-testid，单独输出一份快照，
// 便于调试日志区分「按钮不存在」与「按钮存在但不可点」。
function getEpicQuickBuyButtonSnapshot() {
  const button = findEpicCssModuleButton(EPIC_CSS_MODULE_PREFIX.sidebarBuyButton)
  if (!button) {
    return null
  }

  return {
    source: "css-module:_sidebarBuyButton_",
    text: getButtonText(button),
    disabled: Boolean(button.disabled),
    ariaDisabled: button.getAttribute
      ? button.getAttribute("aria-disabled")
      : null,
    actionable: isElementActionable(button),
  }
}

function listMatchedButtons(candidates) {
  const nodes = Array.from(
    document.querySelectorAll('button, a, input[type="submit"], input[type="button"]'),
  )
  const matched = []

  for (const node of nodes) {
    const text = getButtonText(node)
    if (!text || !textMatchesCandidates(text, candidates)) {
      continue
    }

    matched.push({
      text,
      disabled: Boolean(node.disabled),
      ariaDisabled: node.getAttribute ? node.getAttribute("aria-disabled") : null,
      actionable: isElementActionable(node),
    })

    if (matched.length >= 3) {
      break
    }
  }

  return matched
}
