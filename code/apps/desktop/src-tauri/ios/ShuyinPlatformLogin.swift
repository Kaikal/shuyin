import Darwin
import UIKit
import WebKit

/// iOS 平台账号登录：内嵌各家的官方登录页，从 WKWebView 的 cookie 罐里取凭证。
///
/// 和桌面 `platform_login.rs` / 安卓 `PlatformLoginActivity` 是同一套思路、
/// 同一张判定表（哪个 cookie 算登录成功）：各家官方页面里用户自己扫码 / 输密码 /
/// 收短信，我们只做一件事——轮询这个 webview 的 cookie，看到目标凭证出现就取出来
/// 交给 Rust（Rust 再 emit `platform://login` 给前端落盘）。
///
/// ## 为什么不能在 iOS 走「开官方登录窗」
/// Tauri 移动端没有多 WebView 窗口：iOS 只有一个 WKWebView，桌面那套
/// `WebviewWindowBuilder` + `cookies_for_url` 在 iOS 上根本编不过 / 用不了。
/// 所以这里自己起一个 WKViewController，present 在当前 keyWindow 上。
///
/// ## 为什么手机上不摆二维码
/// 和安卓同理：手机扫不了自己屏幕上的码（多数人只有一台手机）。四家都走
/// 手机号 + 短信 / 账号密码的页面，用 `fitWidth` 把 PC 登录框按屏宽重排，
/// 1 CSS px = 1 pt，输入框回到 40pt，手指点得准。
///
/// ## 和安卓的两个关键差异
///  1. `WKHTTPCookieStore` 读写**全异步**（安卓 `CookieManager` 是同步的）——
///     所以轮询是「异步读 → 回调里判 → 再约下一轮」，绝不能重入（见 `polling`）。
///  2. Swift → Rust / Rust → Swift 一律 **dlsym**（静态 `extern "C"` 会在
///     cargo / swiftc 阶段因对方的 .o 还没生成而链接失败），见两个 C 入口。
@available(iOS 15.0, *)
final class ShuyinPlatformLogin: NSObject, WKNavigationDelegate {
    static let shared = ShuyinPlatformLogin()

    /// Rust → Swift：结果回传给 Rust 的 C 入口 `(source, ok, cookie, cancel, error)`。
    private typealias ResultFn = @convention(c) (
        UnsafePointer<CChar>?, Int32, UnsafePointer<CChar>?, Int32, UnsafePointer<CChar>?
    ) -> Void

    /// 和安卓 PlatformLoginActivity.Spec / 桌面 platform_login::spec 一一对应。
    struct Spec {
        let url: String
        let cookieURL: String
        let altCookieURL: String?
        let keys: [String]
        let title: String
        let hint: String
        /// true = 用桌面 UA（拿到 PC 站的登录表单）；false = 保留系统移动 UA
        let desktopUA: Bool
        /// >0 时注入 `viewport width=N`，把 PC 页面按屏宽重排
        let fitWidth: Int
        let fitCSS: String
        /// 打开后要点几下的元素（切到账号密码 tab），CSS 选择器
        let taps: [String]
        /// 自定义入口脚本（网易云三步、酷我点出登录框），每轮补一次、幂等
        let entryJS: String?
        /// 是否跑「找页面上文字叫『登录』的入口点一下」那套通用钩子
        let tapLoginEntry: Bool
    }

    private var web: WKWebView?
    private var vc: UIViewController?
    private var hintLabel: UILabel?
    /// 顶栏「返回」：第三方页面（忘记密码 / 换登录方式 / QQ 授权页）进去后要能退回来。
    /// 全屏模态没有系统返回手势，只能给按钮。
    private var backButton: UIButton?
    private var source = ""
    private var spec: Spec?
    private var baseline: [String: String] = [:]
    private var baselined = false
    private var settled = false
    /// 异步 cookie 读在飞——防止上一轮没回来下一轮又进，把 baseline 冲掉
    private var polling = false
    private var timer: Timer?
    private var started = Date()
    private let timeout: TimeInterval = 30 * 60

    /* ---------------------------------------------------------------- */
    /* 四家登录页配置（照安卓 spec，平台改版时两家一起改）                */
    /* ---------------------------------------------------------------- */

    /// 桌面 Chrome 的 UA：站点按它给 PC 版页面，登录入口是账号密码表单。
    private static let desktopUA =
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 " +
        "(KHTML, like Gecko) Version/17.0 Safari/605.1.15"

    func loginSpec(for source: String) -> Spec? {
        switch source {
        case "wy":
            // 网易云：PC 站 + 桌面 UA（移动 H5 的登录表单在跨域 iframe 里，
            // 在 WKWebView 里同样渲染不出来；PC 站走 fitWidth 反而能出表单）。
            return Spec(
                url: "https://music.163.com/",
                cookieURL: "https://music.163.com/",
                altCookieURL: "https://y.music.163.com/",
                keys: ["MUSIC_U"],
                title: "登录网易云音乐",
                hint: "点「手机号登录/注册」→ 勾选协议 → 填手机号，收短信验证码",
                desktopUA: true,
                fitWidth: 393,
                fitCSS: Self.wyFitCSS,
                taps: [],
                entryJS: Self.wyHookJS,
                tapLoginEntry: false
            )
        case "kw":
            // 酷我：没有独立登录页，开首页再点登录；账号密码表单被第三方登录盖着，
            // 用 CSS 翻上来（安卓同款，实测过），图形验证码空白时点一下加载。
            return Spec(
                url: "https://www.kuwo.cn/",
                cookieURL: "https://www.kuwo.cn/",
                altCookieURL: nil,
                keys: ["kw_token", "userid", "token"],
                title: "登录酷我音乐",
                hint: "填入酷我帐号（手机号 / 邮箱）和密码，图形验证码点一下图片会刷新",
                desktopUA: true,
                fitWidth: 393,
                fitCSS: Self.kwFitCSS,
                taps: [],
                entryJS: nil,
                tapLoginEntry: true
            )
        case "kg":
            // 酷狗：网页版统一登录页，手机号 + 短信；右上角 a.lgn_account 切账号登录。
            // 前端现在走短信接口，但保留这条以防将来改路由。
            return Spec(
                url: "https://login-user.kugou.com/login/?appid=1014" +
                     "&ref=https://www.kugou.com/reg/web/" +
                     "&redirect_uri=https://staticssl.kugou.com/common/html/login/regok.html" +
                     "&callback=UsLoginCallback",
                cookieURL: "https://www.kugou.com/",
                altCookieURL: "https://login-user.kugou.com/",
                keys: ["KuGoo", "token", "kg_login", "KugouToken"],
                title: "登录酷狗音乐",
                hint: "输手机号 → 发送验证码（先拖滑块拼图）→ 填验证码登录",
                desktopUA: false,
                fitWidth: 393,
                fitCSS: "",
                taps: ["a.lgn_account"],
                entryJS: nil,
                tapLoginEntry: false
            )
        case "tx":
            // QQ 音乐：官方 OAuth 授权页（y.qq.com 登录弹层里那个 iframe 的地址）。
            // 前端现在走短信接口，保留以防改路由。
            return Spec(
                url: "https://graph.qq.com/oauth2.0/authorize?response_type=code" +
                     "&client_id=100497308" +
                     "&redirect_uri=https%3A%2F%2Fy.qq.com%2Fportal%2Fwx_redirect.html" +
                     "%3Flogin_type%3D1%26surl%3Dhttps%253A%252F%252Fy.qq.com%252F" +
                     "&state=state&display=pc&scope=get_user_info%2Cget_app_friends",
                cookieURL: "https://y.qq.com/",
                altCookieURL: "https://ptlogin2.qq.com/",
                keys: ["qqmusic_key", "qm_keyst"],
                title: "登录 QQ 音乐",
                hint: "用 QQ 扫一扫，或在页面上输 QQ 号 / 密码登录",
                desktopUA: true,
                fitWidth: 393,
                fitCSS: Self.txFitCSS,
                taps: [],
                entryJS: nil,
                tapLoginEntry: false
            )
        default:
            return nil
        }
    }

    /* ---------------------------------------------------------------- */
    /* 入口（Rust dlsym 过来）                                           */
    /* ---------------------------------------------------------------- */

    /// 打开登录页。Rust 的 `platform_login` 命令在 iOS 分支 dlsym 调到这里。
    /// 命令是 async 的，可能不在主线程；present 必须回主线程。
    func open(source: String) {
        DispatchQueue.main.async { self.present(source: source) }
    }

    private func present(source: String) {
        /*
         * 每次点登录都是全新一次会话：先把上一次的收尾标志清掉。
         * 不能在 guard 里判 `settled == false`——那会用上一次的残留状态挡住
         * 新登录；更糟的是不支持的平台走 finish 时 settled 还是 true，
         * finish 直接 return，前端就永远等不到结果。
         */
        // 前端等 3 分钟就会超时放行，用户这时重试会再进来一次；旧的登录页
        // 还开着的话先收掉，别叠两张 WKWebView（旧的那张也不再有人接结果了）。
        if vc != nil {
            vc?.dismiss(animated: false)
            vc = nil
            web = nil
            backButton = nil
        }
        settled = false
        timer?.invalidate()
        timer = nil
        guard let sp = loginSpec(for: source) else {
            // 不认识的平台：直接回一个失败，别让前端一直等
            finish(ok: false, error: "该平台暂不支持在手机上登录", source: source)
            return
        }
        self.source = source
        self.spec = sp
        self.baseline = [:]
        self.baselined = false
        self.settled = false
        self.polling = false
        self.started = Date()

        let vc = UIViewController()
        vc.view.backgroundColor = UIColor(red: 0.055, green: 0.059, blue: 0.071, alpha: 1)
        self.vc = vc

        // 顶栏：标题 + 提示 + 刷新 / 关闭
        let bar = UIView()
        bar.translatesAutoresizingMaskIntoConstraints = false
        vc.view.addSubview(bar)
        NSLayoutConstraint.activate([
            bar.topAnchor.constraint(equalTo: vc.view.safeAreaLayoutGuide.topAnchor),
            bar.leadingAnchor.constraint(equalTo: vc.view.leadingAnchor),
            bar.trailingAnchor.constraint(equalTo: vc.view.trailingAnchor),
            bar.heightAnchor.constraint(equalToConstant: 76),
        ])

        /*
         * 返回上一页。
         *
         * 登录页里经常要跳去别处：网易云的「忘记密码」、QQ 的授权页、酷我的
         * 「换个登录方式」。全屏模态既没有系统返回手势（那是 push 才有的
         * interactivePopGesture），也没有导航栏，跳进去之后只剩「关闭」一条路，
         * 用户的原话就是「打开第三方页面没办法返回」。
         * 这里给一个真按钮，能不能点跟 `web.canGoBack` 走。
         */
        let back = UIButton(type: .system)
        back.setTitle("‹ 返回", for: .normal)
        back.titleLabel?.font = .systemFont(ofSize: 14)
        back.setTitleColor(UIColor(red: 0.55, green: 0.58, blue: 0.63, alpha: 1), for: .normal)
        back.setTitleColor(UIColor(red: 0.30, green: 0.32, blue: 0.36, alpha: 1), for: .disabled)
        back.addTarget(self, action: #selector(goBackPage), for: .touchUpInside)
        back.translatesAutoresizingMaskIntoConstraints = false
        back.isEnabled = false
        bar.addSubview(back)
        self.backButton = back

        let title = UILabel()
        title.text = sp.title
        title.textColor = UIColor(red: 0.95, green: 0.95, blue: 0.96, alpha: 1)
        title.font = .boldSystemFont(ofSize: 16)
        title.translatesAutoresizingMaskIntoConstraints = false
        bar.addSubview(title)

        let hint = UILabel()
        hint.text = sp.hint
        hint.textColor = UIColor(red: 0.55, green: 0.58, blue: 0.63, alpha: 1)
        hint.font = .systemFont(ofSize: 11.5)
        hint.numberOfLines = 3
        hint.lineBreakMode = .byTruncatingTail
        hint.translatesAutoresizingMaskIntoConstraints = false
        bar.addSubview(hint)
        self.hintLabel = hint

        let refresh = UIButton(type: .system)
        refresh.setTitle("刷新", for: .normal)
        refresh.setTitleColor(UIColor(red: 0.55, green: 0.58, blue: 0.63, alpha: 1), for: .normal)
        refresh.titleLabel?.font = .systemFont(ofSize: 14)
        refresh.addTarget(self, action: #selector(reloadPage), for: .touchUpInside)
        refresh.translatesAutoresizingMaskIntoConstraints = false
        bar.addSubview(refresh)

        let close = UIButton(type: .system)
        close.setTitle("关闭", for: .normal)
        close.setTitleColor(UIColor(red: 0.55, green: 0.58, blue: 0.63, alpha: 1), for: .normal)
        close.titleLabel?.font = .systemFont(ofSize: 14)
        close.addTarget(self, action: #selector(closePage), for: .touchUpInside)
        close.translatesAutoresizingMaskIntoConstraints = false
        bar.addSubview(close)

        NSLayoutConstraint.activate([
            back.leadingAnchor.constraint(equalTo: bar.leadingAnchor, constant: 12),
            back.centerYAnchor.constraint(equalTo: title.centerYAnchor),
            title.topAnchor.constraint(equalTo: bar.topAnchor, constant: 6),
            title.leadingAnchor.constraint(equalTo: back.trailingAnchor, constant: 8),
            title.trailingAnchor.constraint(lessThanOrEqualTo: refresh.leadingAnchor, constant: -8),
            hint.topAnchor.constraint(equalTo: title.bottomAnchor, constant: 2),
            hint.leadingAnchor.constraint(equalTo: title.leadingAnchor),
            hint.trailingAnchor.constraint(lessThanOrEqualTo: close.leadingAnchor, constant: -8),
            hint.bottomAnchor.constraint(lessThanOrEqualTo: bar.bottomAnchor, constant: -2),
            refresh.topAnchor.constraint(equalTo: bar.topAnchor, constant: 8),
            refresh.trailingAnchor.constraint(equalTo: close.leadingAnchor, constant: -12),
            close.topAnchor.constraint(equalTo: bar.topAnchor, constant: 8),
            close.trailingAnchor.constraint(equalTo: bar.trailingAnchor, constant: -12),
        ])

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.userContentController.addUserScript(
            WKUserScript(source: Self.fitScript(sp), injectionTime: .atDocumentEnd, forMainFrameOnly: true)
        )
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        // 左边缘右滑返回：WKWebView 自带的那套（跟 Safari 一样），只在边缘起手，
        // 不影响页面本身的滚动。顶栏「返回」是给不知道手势的人的托底。
        web.allowsBackForwardNavigationGestures = true
        web.backgroundColor = vc.view.backgroundColor
        if sp.desktopUA { web.customUserAgent = Self.desktopUA }
        // 页面里「打开 App」的跳转（orpheus:// / kugou:// / intent://）会把系统切走，
        // 登录页被压后台，用户回来以为「登录失败」。这些页面在 WKWebView 里本来就能登录，
        // 所以只放行 http(s)。
        web.translatesAutoresizingMaskIntoConstraints = false
        vc.view.addSubview(web)
        self.web = web
        NSLayoutConstraint.activate([
            web.topAnchor.constraint(equalTo: bar.bottomAnchor),
            web.leadingAnchor.constraint(equalTo: vc.view.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: vc.view.trailingAnchor),
            web.bottomAnchor.constraint(equalTo: vc.view.bottomAnchor),
        ])

        vc.modalPresentationStyle = .fullScreen
        guard let top = Self.topViewController() else {
            finish(ok: false, error: "找不到可显示登录页的界面")
            return
        }
        top.present(vc, animated: true) { [weak self] in
            // 先清掉本平台的旧凭证再开页面：不清的话网易云读到旧 MUSIC_U 会直接
            // 跳回首页，用户看不到登录表单（安卓同款死循环）。
            self?.clearSpecCookies(sp) {
                guard let url = URL(string: sp.url) else {
                    self?.finish(ok: false, error: "登录页地址不合法")
                    return
                }
                web.load(URLRequest(url: url))
                // 等游客 cookie 写完再拍 baseline；太早拍会把游客 token 当成「登录成功」
                DispatchQueue.main.asyncAfter(deadline: .now() + 3.0) { self?.tick() }
            }
        }
    }

    private static func topViewController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
        let window = scenes.flatMap { $0.windows }.first { $0.isKeyWindow }
            ?? scenes.flatMap { $0.windows }.first
        var top = window?.rootViewController
        while let next = top?.presentedViewController { top = next }
        return top
    }

    @objc private func goBackPage() {
        guard let web = web, web.canGoBack else { return }
        web.goBack()
    }

    /// 顶栏「返回」能不能点，只认浏览历史。
    ///
    /// SPA 换个路由（QQ 授权页那种）不会触发 didFinish，所以除了导航回调，
    /// 轮询 `tick()` 里也会顺手同步一次——反正每轮都要过一遍主线程。
    private func syncBackButton() {
        guard let b = backButton else { return }
        let can = web?.canGoBack ?? false
        if b.isEnabled != can { b.isEnabled = can }
    }

    @objc private func closePage() {
        finish(ok: false, cancel: true)
    }

    @objc private func reloadPage() {
        guard let web = web, let sp = spec else { return }
        clearSpecCookies(sp) {
            self.baseline = [:]
            self.baselined = false
            web.reload()
            DispatchQueue.main.asyncAfter(deadline: .now() + 3.0) { self.tick() }
        }
    }

    /* ---------------------------------------------------------------- */
    /* WKNavigationDelegate                                              */
    /* ---------------------------------------------------------------- */

    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url, let scheme = url.scheme else {
            decisionHandler(.allow)
            return
        }
        guard scheme == "http" || scheme == "https" else {
            decisionHandler(.cancel)
            return
        }
        /*
         * target=_blank 的链接（「忘记密码」「注册」「换个方式登录」常常这么写）
         * 在 WKWebView 里既不会开新窗口也不会回退到当前页，点了完全没反应，
         * 用户看到的就是「卡住了 / 回不去」。这里直接塞回当前页加载，
         * 至少进得去，也退得回来（顶栏那颗「返回」）。
         */
        if navigationAction.targetFrame == nil {
            webView.load(navigationAction.request)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        // 页面每次导航都会换文档，注入脚本跟着没了 → 补一次（WKUserScript 也会在
        // 新文档里自动跑，这里再补一次覆盖「脚本执行时 DOM 还没好」的情况）
        if let sp = spec { webView.evaluateJavaScript(Self.fitScript(sp), completionHandler: nil) }
        // 登录框弹出来 / 键盘收起后 WKWebView 偶尔被量成 0 高，强制重排一次
        webView.setNeedsLayout()
        webView.layoutIfNeeded()
        syncBackButton()
    }

    func webView(_ webView: WKWebView,
                 didStartProvisionalNavigation navigation: WKNavigation!) {
        // 新页面一开始就走这里；此时 canGoBack 已经能反映「这次是第几层」
        syncBackButton()
    }

    func webView(_ webView: WKWebView,
                 didFailProvisionalNavigation navigation: WKNavigation!,
                 withError error: Error) {
        syncBackButton()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        setHint("页面打不开（\(error.localizedDescription)）—— 检查网络后点刷新", warn: true)
    }

    private func setHint(_ text: String, warn: Bool = false) {
        guard hintLabel?.text != text else { return }
        hintLabel?.text = text
        hintLabel?.textColor = warn
            ? UIColor(red: 1, green: 0.55, blue: 0.55, alpha: 1)
            : UIColor(red: 0.55, green: 0.58, blue: 0.63, alpha: 1)
    }

    /* ---------------------------------------------------------------- */
    /* Cookie：清旧 / 异步读 / 判变化                                     */
    /* ---------------------------------------------------------------- */

    private static func host(_ url: String) -> String {
        URL(string: url)?.host ?? ""
    }

    /// cookie.domain 可能是 `.music.163.com`，要能匹配 `music.163.com` 与它的子域。
    private static func domainMatches(_ domain: String, _ host: String) -> Bool {
        let d = domain.hasPrefix(".") ? String(domain.dropFirst()) : domain
        return host == d || host.hasSuffix("." + d)
    }

    private func clearSpecCookies(_ sp: Spec, done: @escaping () -> Void) {
        let store = WKWebsiteDataStore.default().httpCookieStore
        store.getAllCookies { cookies in
            let mainHost = Self.host(sp.cookieURL)
            let altHost = sp.altCookieURL.map(Self.host)
            let group = DispatchGroup()
            for c in cookies where sp.keys.contains(c.name) {
                guard Self.domainMatches(c.domain, mainHost) ||
                      (altHost.map { Self.domainMatches(c.domain, $0) } ?? false) else { continue }
                group.enter()
                store.delete(c) { group.leave() }
            }
            group.notify(queue: .main) { done() }
        }
    }

    /// 异步读 cookie，拼成可直接塞进请求头的 `k=v; k=v`。主域优先，alt 域只补缺的 key。
    private func readCookie(_ sp: Spec, done: @escaping (String) -> Void) {
        let store = WKWebsiteDataStore.default().httpCookieStore
        store.getAllCookies { cookies in
            let mainHost = Self.host(sp.cookieURL)
            let altHost = sp.altCookieURL.map(Self.host)
            var main: [String: String] = [:]
            var alt: [String: String] = [:]
            for c in cookies where !c.value.isEmpty {
                if Self.domainMatches(c.domain, mainHost) {
                    main[c.name] = c.value
                } else if let a = altHost, Self.domainMatches(c.domain, a) {
                    alt[c.name] = c.value
                }
            }
            var seen = Set(main.keys)
            var parts = main.map { "\($0.key)=\($0.value)" }
            for (k, v) in alt where !seen.contains(k) {
                seen.insert(k)
                parts.append("\(k)=\(v)")
            }
            let joined = parts.joined(separator: "; ")
            DispatchQueue.main.async { done(joined) }
        }
    }

    private func parse(_ cookie: String) -> [String: String] {
        var out: [String: String] = [:]
        for seg in cookie.split(separator: ";") {
            let s = seg.trimmingCharacters(in: .whitespaces)
            guard let i = s.firstIndex(of: "=") else { continue }
            let k = String(s[..<i]).trimmingCharacters(in: .whitespaces)
            let v = String(s[s.index(after: i)...]).trimmingCharacters(in: .whitespaces)
            if !k.isEmpty { out[k] = v }
        }
        return out
    }

    /// 一轮轮询：异步读 → 判 → 约下一轮。`polling` 保证同时只有一轮在飞。
    private func tick() {
        guard !settled, !polling, let sp = spec else { return }
        polling = true
        readCookie(sp) { [weak self] cookie in
            guard let self = self, !self.settled else { return }
            self.polling = false
            self.syncBackButton()
            let now = self.parse(cookie)
            if !self.baselined {
                // 第一轮无条件把当前 cookie 当基线（哪怕是空的）
                self.baseline = now
                self.baselined = true
            } else {
                for k in sp.keys {
                    if let v = now[k], !v.isEmpty, v != self.baseline[k] {
                        self.setHint("已拿到登录凭证，正在返回…")
                        self.finish(ok: true, cookie: cookie)
                        return
                    }
                }
            }
            if Date().timeIntervalSince(self.started) > self.timeout {
                let lack = sp.keys.filter { (now[$0] ?? "").isEmpty }.joined(separator: "/")
                self.finish(ok: false, error: "登录没完成，没读到 \(lack)")
                return
            }
            // 页面是 SPA，DOM 随时重建 → 每轮补钩子（脚本自己幂等）
            if let web = self.web { web.evaluateJavaScript(Self.fitScript(sp), completionHandler: nil) }
            self.timer = Timer.scheduledTimer(withTimeInterval: 0.9, repeats: false) { [weak self] _ in
                self?.tick()
            }
        }
    }

    /* ---------------------------------------------------------------- */
    /* 收尾：回传 Rust                                                   */
    /* ---------------------------------------------------------------- */

    private func finish(ok: Bool, cookie: String = "", cancel: Bool = false,
                        error: String = "", source: String? = nil) {
        guard !settled else { return }
        settled = true
        timer?.invalidate()
        timer = nil
        if let vc = vc {
            vc.dismiss(animated: true)
            self.vc = nil
        }
        web = nil
        hintLabel = nil
        backButton = nil
        let src = source ?? self.source
        guard let h = dlopen(nil, RTLD_NOW), let sym = dlsym(h, "shuyin_login_result") else {
            NSLog("[shuyin] login result: Rust 回调符号没找到")
            return
        }
        let fn = unsafeBitCast(sym, to: ResultFn.self)
        src.withCString { s in
            cookie.withCString { c in
                error.withCString { e in
                    fn(s, ok ? 1 : 0, c, cancel ? 1 : 0, e)
                }
            }
        }
    }

    /* ---------------------------------------------------------------- */
    /* 注入脚本                                                          */
    /* ---------------------------------------------------------------- */

    /// 把 PC 登录页改造成手机上能用的形状 + 点开登录框 + 切账号密码 tab。
    /// 每轮轮询都跑一遍（页面是 SPA，DOM 会重建），内部全部靠 data-* 标记幂等。
    private static func fitScript(_ sp: Spec) -> String {
        let css = sp.fitCSS
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "'", with: "\\'")
            .replacingOccurrences(of: "\n", with: " ")
        let taps = sp.taps.map { t in
            "'" + t.replacingOccurrences(of: "\\", with: "\\\\")
                    .replacingOccurrences(of: "'", with: "\\'") + "'"
        }.joined(separator: ",")
        let width = sp.fitWidth
        let entry = sp.entryJS ?? ""
        let tapLogin = sp.tapLoginEntry ? "true" : "false"
        return """
        (function(){
          try {
            var W = \(width), CSS = '\(css)', TAPS = [\(taps)];
            if (W > 0) {
              var m = document.querySelector('meta[name=viewport]');
              if (!m) { m = document.createElement('meta'); m.setAttribute('name','viewport');
                        (document.head||document.documentElement).appendChild(m); }
              var want = 'width=' + W + ', initial-scale=1';
              if (m.getAttribute('content') !== want) m.setAttribute('content', want);
            }
            if (CSS) {
              var s = document.getElementById('__sy_fit');
              if (!s) { s = document.createElement('style'); s.id='__sy_fit';
                        (document.head||document.documentElement).appendChild(s); }
              if (s.textContent !== CSS) s.textContent = CSS;
            }
            for (var i=0;i<TAPS.length;i++) {
              var el = document.querySelector(TAPS[i]);
              if (!el) continue;
              var n = parseInt(el.getAttribute('data-sy-tap')||'0',10);
              if (n < 6) { el.setAttribute('data-sy-tap', String(n+1)); el.click(); }
            }
            var cap = document.querySelector('.login_code');
            if (cap && !cap.getAttribute('src')) cap.click();
          } catch(e) {}
          \(entry)
          if (\(tapLogin)) { try { syTapLogin() } catch(e) {} }
          function syTapLogin() {
            if (window.__syLoginHooked) return;
            window.__syLoginHooked = true;
            var TEXT = ['登录','登陆','立即登录','登录/注册','登录 / 注册','去登录','账号登录'];
            var all = document.querySelectorAll('a,button,span,div,[role=button]');
            for (var i=0;i<all.length;i++) {
              var el = all[i];
              if (el.children && el.children.length) continue;
              var t = (el.textContent||'').trim();
              if (TEXT.indexOf(t) < 0) continue;
              var r = el.getBoundingClientRect();
              if (r.width < 8 || r.height < 8) continue;
              el.click();
              return;
            }
          }
        })();
        """
    }

    /// 网易云 PC 站在 393pt 宽下的重排 + 登录入口三步脚本（同安卓 WY_HOOK_JS）。
    private static let wyFitCSS =
        "html,body{min-width:0!important;width:100%!important;overflow-x:hidden!important}" +
        ".mrc-modal-container{max-width:100%!important}" +
        ".m-download,.m-app-download,[class*=download-client]{display:none!important}"

    private static let wyHookJS = """
    (function(){
      var w=window, now=Date.now();
      w.__syWy=w.__syWy||{t:0};
      if (now-w.__syWy.t < 1200) return;
      function T(e){return (e.textContent||'').replace(/\\s+/g,'');}
      function pick(label,root){
        var all=(root||document).querySelectorAll('a,button,span,div,li,p'),hit=null;
        for(var i=0;i<all.length;i++){
          var e=all[i]; if(T(e)!==label) continue;
          var inner=false;
          for(var j=0;j<e.children.length;j++){if(T(e.children[j])===label){inner=true;break;}}
          if(inner) continue;
          var r=e.getBoundingClientRect(); if(r.width<4||r.height<4) continue;
          hit=e;
        }
        return hit;
      }
      try{
        var modal=document.querySelector('.mrc-modal-show,.mrc-modal');
        if(!modal){
          var bar=document.querySelector('.m-topbar')||document.querySelector('#g-topbar')||document.body;
          var entry=pick('登录',bar);
          if(entry){w.__syWy.t=now;entry.click();}
          return;
        }
        if(document.querySelector('#captcha-login-box')){w.__syWy.t=now;return;}
        var body=T(modal);
        if(body.indexOf('手机号登录/注册')>=0){
          var box=modal.querySelector('input[type=checkbox]');
          if(box&&!box.checked) box.click();
          var phone=pick('手机号登录/注册',modal);
          if(phone){w.__syWy.t=now;phone.click();}
          return;
        }
        if(body.indexOf('扫码登录')>=0){
          var other=pick('选择其他登录模式',modal);
          if(other){w.__syWy.t=now;other.click();}
        }
      }catch(e){}
    })();
    """

    /// 酷我：放开 min-width + 把被第三方登录盖住的账号密码表单翻上来。
    private static let kwFitCSS =
        "html,body{min-width:0!important;width:100%!important;overflow-x:hidden!important}" +
        ".sy-login{position:fixed!important;left:50%!important;top:50%!important;margin:0!important;" +
        "transform:translate(-50%,-50%)!important;z-index:99999!important}" +
        ".sy-login .platforms{display:none!important}.sy-login .account{display:block!important}"

    /// QQ 授权页竖排修正（同安卓 TX_FIT_JS）。
    private static let txFitCSS =
        "#combine_page.vertical{margin-left:0!important}#lay_top{display:none!important}"
}

/* ------------------------------------------------------------------ */
/* 给 Rust 调的 C 入口                                                  */
/* ------------------------------------------------------------------ */

/// 符号锚点：App 启动时 Rust dlsym 调一次，确保整个类连同下面的
/// `@_cdecl` 符号不被 Release 的 -dead_strip 剥掉（同 pip / island）。
@_cdecl("shuyin_login_adopt")
public func shuyinLoginAdopt() {
    NSLog("[shuyin] platform login adopt (symbol alive)")
    guard #available(iOS 15.0, *) else { return }
    _ = ShuyinPlatformLogin.shared
}

/// Rust 的 `platform_login` 命令 dlsym 到这里打开登录页。
@_cdecl("shuyin_login_open")
public func shuyinLoginOpen(_ source: UnsafePointer<CChar>?) {
    guard #available(iOS 15.0, *), let source = source else { return }
    ShuyinPlatformLogin.shared.open(source: String(cString: source))
}
