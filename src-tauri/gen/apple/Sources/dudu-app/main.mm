#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>
#import <Network/Network.h>
#import <AVFoundation/AVFoundation.h>
#import <objc/runtime.h>
#include <arpa/inet.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <netinet/in.h>
#include "bindings/bindings.h"

namespace {

static NSString *gPendingDeepLinkUrl = nil;
static uint64_t gDeepLinkSeq = 0;
static NSString *gLastEnqueuedUrl = nil;
static NSTimeInterval gLastEnqueuedTime = 0;

static NSString *duduJsonQuoteString(NSString *raw) {
	if (raw == nil) {
		return @"\"\"";
	}
	NSError *err = nil;
	NSData *data = [NSJSONSerialization dataWithJSONObject:@[raw] options:0 error:&err];
	if (err != nil || data == nil || data.length < 2) {
		return @"\"\"";
	}
	NSString *arrJson = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
	if (arrJson.length < 2) {
		return @"\"\"";
	}
	return [arrJson substringWithRange:NSMakeRange(1, arrJson.length - 2)];
}

static NSString *duduSerializeJsonArray(NSArray *items) {
	if (items == nil || items.count == 0) {
		return @"[]";
	}
	NSError *err = nil;
	NSData *data = [NSJSONSerialization dataWithJSONObject:items options:0 error:&err];
	if (err != nil || data == nil) {
		return @"[]";
	}
	NSString *json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
	return json.length > 0 ? json : @"[]";
}

static NSArray<NSString *> *duduCollectLocalIPv4s() {
	NSMutableArray<NSString *> *result = [NSMutableArray array];
	NSMutableSet<NSString *> *seen = [NSMutableSet set];
	struct ifaddrs *interfaces = NULL;
	if (getifaddrs(&interfaces) != 0 || interfaces == NULL) {
		return result;
	}
	for (struct ifaddrs *ifa = interfaces; ifa != NULL; ifa = ifa->ifa_next) {
		if (ifa->ifa_addr == NULL || ifa->ifa_addr->sa_family != AF_INET) {
			continue;
		}
		if ((ifa->ifa_flags & IFF_UP) == 0 || (ifa->ifa_flags & IFF_LOOPBACK) != 0) {
			continue;
		}
		const char *ifNameC = ifa->ifa_name;
		if (ifNameC == NULL) {
			continue;
		}
		NSString *ifName = [NSString stringWithUTF8String:ifNameC];
		// Skip cellular pdp_ip* interfaces; keep Wi-Fi/LAN (en*, bridge*) and Tailscale/VPN (utun*)
		if ([ifName hasPrefix:@"pdp_ip"]) {
			continue;
		}
		char addrBuf[INET_ADDRSTRLEN] = {0};
		const struct sockaddr_in *sin = (const struct sockaddr_in *)ifa->ifa_addr;
		if (inet_ntop(AF_INET, &sin->sin_addr, addrBuf, sizeof(addrBuf)) == NULL) {
			continue;
		}
		NSString *ip = [NSString stringWithUTF8String:addrBuf];
		if (ip.length == 0 || [ip hasPrefix:@"127."] || [ip hasPrefix:@"169.254."]) {
			continue;
		}
		if (![seen containsObject:ip]) {
			[seen addObject:ip];
			[result addObject:ip];
		}
	}
	freeifaddrs(interfaces);
	return result;
}

static void duduCollectWebViewsInView(UIView *view, NSMutableArray<WKWebView *> *out, NSMutableSet<NSValue *> *seen) {
	if (view == nil) {
		return;
	}
	if ([view isKindOfClass:[WKWebView class]]) {
		NSValue *ptrKey = [NSValue valueWithNonretainedObject:view];
		if (![seen containsObject:ptrKey]) {
			[seen addObject:ptrKey];
			[out addObject:(WKWebView *)view];
		}
	}
	for (UIView *subview in view.subviews) {
		duduCollectWebViewsInView(subview, out, seen);
	}
}

// Returns YES only for the app's own normal-level content UIWindow.
// Strictly excludes UIKit system overlay windows (`UITextEffectsWindow`,
// `UIRemoteKeyboardWindow`, `_UI*` windows, `UIInputWindowController` hosts, etc.)
// whose transparent full-screen containers sit ABOVE the app window; painting those
// windows or their rootViewController.view opaque blanks out the entire screen!
static BOOL duduIsAppContentWindow(UIWindow *window) {
	if (window == nil) {
		return NO;
	}
	if (window.windowLevel != UIWindowLevelNormal) {
		return NO;
	}
	NSString *winClassName = NSStringFromClass([window class]);
	if (winClassName.length == 0 ||
		[winClassName hasPrefix:@"UITextEffects"] ||
		[winClassName hasPrefix:@"UIRemoteKeyboard"] ||
		[winClassName hasPrefix:@"UIAutoRotating"] ||
		[winClassName hasPrefix:@"UIStatusBar"] ||
		[winClassName hasPrefix:@"_UI"]) {
		return NO;
	}
	UIViewController *rootVC = window.rootViewController;
	if (rootVC != nil) {
		NSString *vcClassName = NSStringFromClass([rootVC class]);
		if ([vcClassName hasPrefix:@"UIInputWindow"] ||
			[vcClassName hasPrefix:@"UICompatibilityInput"] ||
			[vcClassName hasPrefix:@"UIEditingOverlay"] ||
			[vcClassName hasPrefix:@"_UI"]) {
			return NO;
		}
	}
	return YES;
}

static NSArray<WKWebView *> *duduFindAllWebViews() {
	NSMutableArray<WKWebView *> *webViews = [NSMutableArray array];
	NSMutableSet<NSValue *> *seen = [NSMutableSet set];

	NSSet<UIScene *> *scenes = UIApplication.sharedApplication.connectedScenes;
	for (UIScene *scene in scenes) {
		if ([scene isKindOfClass:[UIWindowScene class]]) {
			UIWindowScene *windowScene = (UIWindowScene *)scene;
			for (UIWindow *window in windowScene.windows) {
				if (!duduIsAppContentWindow(window)) {
					continue;
				}
				duduCollectWebViewsInView(window, webViews, seen);
			}
		}
	}
	return webViews;
}

static void notifyGatewayActive() {
	for (WKWebView *webView in duduFindAllWebViews()) {
		[webView evaluateJavaScript:@"window.dispatchEvent(new Event('gateway-active'))" completionHandler:nil];
	}
}

static void observeGatewayNetworkPath() {
	static nw_path_monitor_t monitor = nw_path_monitor_create();
	__block BOOL receivedInitialPath = NO;
	nw_path_monitor_set_queue(monitor, dispatch_get_main_queue());
	nw_path_monitor_set_update_handler(monitor, ^(nw_path_t path) {
		if (receivedInitialPath && nw_path_get_status(path) == nw_path_status_satisfied &&
			UIApplication.sharedApplication.applicationState == UIApplicationStateActive) {
			notifyGatewayActive();
		}
		receivedInitialPath = YES;
	});
	nw_path_monitor_start(monitor);
}

static UIViewController *duduTopViewController() {
	UIWindow *keyWindow = nil;
	for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
		if ([scene isKindOfClass:[UIWindowScene class]]) {
			UIWindowScene *ws = (UIWindowScene *)scene;
			for (UIWindow *win in ws.windows) {
				if (!duduIsAppContentWindow(win)) {
					continue;
				}
				if (win.isKeyWindow) {
					keyWindow = win;
					break;
				}
				if (keyWindow == nil) {
					keyWindow = win;
				}
			}
		}
	}
	UIViewController *vc = keyWindow.rootViewController;
	while (vc.presentedViewController != nil) {
		vc = vc.presentedViewController;
	}
	return vc;
}

static void duduDispatchQrStringToWebViews(NSString *rawScanned);

} // namespace

@interface DuduQrScannerViewController : UIViewController <AVCaptureMetadataOutputObjectsDelegate>
@property (nonatomic, copy) void (^onCodeScanned)(NSString *code);
@end

@implementation DuduQrScannerViewController {
	AVCaptureSession *_session;
	AVCaptureVideoPreviewLayer *_previewLayer;
	UIView *_reticleView;
	UILabel *_hintLabel;
	UIButton *_closeButton;
	BOOL _handledResult;
}

- (void)viewDidLoad {
	[super viewDidLoad];
	self.view.backgroundColor = [UIColor colorWithRed:0.04 green:0.04 blue:0.05 alpha:1.0];

	_reticleView = [[UIView alloc] initWithFrame:CGRectZero];
	_reticleView.layer.borderColor = [UIColor colorWithWhite:1.0 alpha:0.86].CGColor;
	_reticleView.layer.borderWidth = 2.0;
	_reticleView.layer.cornerRadius = 24.0;
	_reticleView.backgroundColor = [UIColor clearColor];
	[self.view addSubview:_reticleView];

	_hintLabel = [[UILabel alloc] initWithFrame:CGRectZero];
	_hintLabel.text = @"将终端 dudu-daemon pair 的二维码置于框内";
	_hintLabel.textColor = [UIColor colorWithWhite:0.95 alpha:0.92];
	_hintLabel.font = [UIFont systemFontOfSize:14.5 weight:UIFontWeightMedium];
	_hintLabel.textAlignment = NSTextAlignmentCenter;
	_hintLabel.numberOfLines = 2;
	[self.view addSubview:_hintLabel];

	_closeButton = [UIButton buttonWithType:UIButtonTypeSystem];
	[_closeButton setTitle:@"✕ 关闭" forState:UIControlStateNormal];
	[_closeButton setTitleColor:[UIColor whiteColor] forState:UIControlStateNormal];
	_closeButton.titleLabel.font = [UIFont systemFontOfSize:14.0 weight:UIFontWeightSemibold];
	_closeButton.backgroundColor = [UIColor colorWithWhite:0.12 alpha:0.78];
	_closeButton.layer.cornerRadius = 18.0;
	[_closeButton addTarget:self action:@selector(handleCloseTap) forControlEvents:UIControlEventTouchUpInside];
	[self.view addSubview:_closeButton];

	[self checkPermissionAndStartCamera];
}

- (void)viewDidLayoutSubviews {
	[super viewDidLayoutSubviews];
	CGRect bounds = self.view.bounds;
	if (_previewLayer != nil) {
		_previewLayer.frame = bounds;
	}
	CGFloat boxSize = MIN(bounds.size.width - 80.0, 256.0);
	_reticleView.frame = CGRectMake(
		(bounds.size.width - boxSize) * 0.5,
		(bounds.size.height - boxSize) * 0.5 - 24.0,
		boxSize,
		boxSize
	);
	_hintLabel.frame = CGRectMake(
		24.0,
		CGRectGetMaxY(_reticleView.frame) + 22.0,
		bounds.size.width - 48.0,
		44.0
	);
	CGFloat topInset = self.view.safeAreaInsets.top > 0 ? self.view.safeAreaInsets.top : 20.0;
	_closeButton.frame = CGRectMake(bounds.size.width - 96.0, topInset + 12.0, 78.0, 36.0);
}

- (void)checkPermissionAndStartCamera {
	AVAuthorizationStatus status = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo];
	if (status == AVAuthorizationStatusAuthorized) {
		[self setupCaptureSession];
	} else if (status == AVAuthorizationStatusNotDetermined) {
		__weak typeof(self) weakSelf = self;
		[AVCaptureDevice requestAccessForMediaType:AVMediaTypeVideo completionHandler:^(BOOL granted) {
			dispatch_async(dispatch_get_main_queue(), ^{
				__strong typeof(weakSelf) strongSelf = weakSelf;
				if (strongSelf == nil) return;
				if (granted) {
					[strongSelf setupCaptureSession];
				} else {
					strongSelf->_hintLabel.text = @"请在 iPhone「设置 → dudu → 相机」允许相机权限";
				}
			});
		}];
	} else {
		_hintLabel.text = @"请在 iPhone「设置 → dudu → 相机」开启相机权限后再试";
	}
}

- (void)setupCaptureSession {
	if (_session != nil) {
		return;
	}
	AVCaptureDevice *device = [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeVideo];
	if (device == nil) {
		_hintLabel.text = @"当前设备没有可用摄像头";
		return;
	}
	NSError *err = nil;
	AVCaptureDeviceInput *input = [AVCaptureDeviceInput deviceInputWithDevice:device error:&err];
	if (input == nil || err != nil) {
		_hintLabel.text = @"无法打开摄像头";
		return;
	}

	AVCaptureSession *session = [[AVCaptureSession alloc] init];
	if ([session canAddInput:input]) {
		[session addInput:input];
	}

	AVCaptureMetadataOutput *output = [[AVCaptureMetadataOutput alloc] init];
	if ([session canAddOutput:output]) {
		[session addOutput:output];
		[output setMetadataObjectsDelegate:self queue:dispatch_get_main_queue()];
		if ([output.availableMetadataObjectTypes containsObject:AVMetadataObjectTypeQRCode]) {
			output.metadataObjectTypes = @[AVMetadataObjectTypeQRCode];
		}
	}

	AVCaptureVideoPreviewLayer *preview = [AVCaptureVideoPreviewLayer layerWithSession:session];
	preview.videoGravity = AVLayerVideoGravityResizeAspectFill;
	preview.frame = self.view.bounds;
	[self.view.layer insertSublayer:preview atIndex:0];

	_session = session;
	_previewLayer = preview;

	dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
		[session startRunning];
	});
}

- (void)captureOutput:(__unused AVCaptureOutput *)output
didOutputMetadataObjects:(NSArray<__kindof AVMetadataObject *> *)metadataObjects
	   fromConnection:(__unused AVCaptureConnection *)connection {
	if (_handledResult) {
		return;
	}
	for (AVMetadataObject *obj in metadataObjects) {
		if (![obj isKindOfClass:[AVMetadataMachineReadableCodeObject class]]) {
			continue;
		}
		AVMetadataMachineReadableCodeObject *readable = (AVMetadataMachineReadableCodeObject *)obj;
		NSString *val = [readable.stringValue stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
		if (val.length == 0) {
			continue;
		}
		_handledResult = YES;
		UIImpactFeedbackGenerator *gen = [[UIImpactFeedbackGenerator alloc] initWithStyle:UIImpactFeedbackStyleMedium];
		[gen impactOccurred];
		[_session stopRunning];

		void (^cb)(NSString *) = self.onCodeScanned;
		[self dismissViewControllerAnimated:YES completion:^{
			if (cb != nil) {
				cb(val);
			}
		}];
		break;
	}
}

- (void)handleCloseTap {
	[_session stopRunning];
	[self dismissViewControllerAnimated:YES completion:nil];
}

- (void)viewWillDisappear:(BOOL)animated {
	[super viewWillDisappear:animated];
	[_session stopRunning];
}

@end

namespace {

static NSString * const kDuduNativeThemeBgKey = @"dudu.nativeThemeBg";
static NSString * const kDuduNativeThemeDarkKey = @"dudu.nativeThemeDark";

static UIColor *duduDefaultThemeColor(BOOL isDark) {
	if (isDark) {
		return [UIColor colorWithRed:10.0 / 255.0 green:10.0 / 255.0 blue:12.0 / 255.0 alpha:1.0];
	}
	return [UIColor colorWithRed:250.0 / 255.0 green:250.0 / 255.0 blue:248.0 / 255.0 alpha:1.0];
}

static UIColor *duduColorFromCssString(NSString *raw) {
	if (![raw isKindOfClass:[NSString class]]) {
		return nil;
	}
	NSString *s = [[raw stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]] lowercaseString];
	if (s.length == 0) {
		return nil;
	}
	if ([s hasPrefix:@"#"]) {
		NSString *hex = [s substringFromIndex:1];
		unsigned int value = 0;
		if (hex.length == 3) {
			NSScanner *scanner = [NSScanner scannerWithString:hex];
			if ([scanner scanHexInt:&value]) {
				CGFloat r = (((value >> 8) & 0xF) * 17) / 255.0;
				CGFloat g = (((value >> 4) & 0xF) * 17) / 255.0;
				CGFloat b = ((value & 0xF) * 17) / 255.0;
				return [UIColor colorWithRed:r green:g blue:b alpha:1.0];
			}
		} else if (hex.length == 6 || hex.length == 8) {
			NSString *rgbHex = [hex substringToIndex:6];
			NSScanner *scanner = [NSScanner scannerWithString:rgbHex];
			if ([scanner scanHexInt:&value]) {
				CGFloat r = ((value >> 16) & 0xFF) / 255.0;
				CGFloat g = ((value >> 8) & 0xFF) / 255.0;
				CGFloat b = (value & 0xFF) / 255.0;
				return [UIColor colorWithRed:r green:g blue:b alpha:1.0];
			}
		}
		return nil;
	}
	if ([s hasPrefix:@"rgb("] || [s hasPrefix:@"rgba("]) {
		NSRange openParen = [s rangeOfString:@"("];
		NSRange closeParen = [s rangeOfString:@")" options:NSBackwardsSearch];
		if (openParen.location != NSNotFound && closeParen.location != NSNotFound && closeParen.location > openParen.location + 1) {
			NSString *inner = [s substringWithRange:NSMakeRange(openParen.location + 1, closeParen.location - openParen.location - 1)];
			NSArray<NSString *> *parts = [inner componentsSeparatedByString:@","];
			if (parts.count >= 3) {
				CGFloat r = fmin(fmax([parts[0] doubleValue], 0.0), 255.0) / 255.0;
				CGFloat g = fmin(fmax([parts[1] doubleValue], 0.0), 255.0) / 255.0;
				CGFloat b = fmin(fmax([parts[2] doubleValue], 0.0), 255.0) / 255.0;
				return [UIColor colorWithRed:r green:g blue:b alpha:1.0];
			}
		}
	}
	return nil;
}

static id duduNilInputAccessoryView(id _self, SEL _cmd) {
	(void)_self;
	(void)_cmd;
	return nil;
}

static NSMutableSet<NSString *> *duduPatchedContentViewClasses() {
	static NSMutableSet<NSString *> *sPatched = nil;
	static dispatch_once_t onceToken;
	dispatch_once(&onceToken, ^{
		sPatched = [NSMutableSet set];
	});
	return sPatched;
}

// Hides the default iOS WKWebView form accessory bar (`^ v ✓`) by replacing public
// `UIResponder.inputAccessoryView` directly on the `WKContentView` class once per process.
// Avoids runtime isa-swizzling, dynamic subclass allocation, KVO class mismatches,
// and mid-animation input-view reloads while leaving native UIKit text inputs untouched.
static void duduHideInputAccessoryViewForWebView(WKWebView *webView) {
	if (webView == nil) {
		return;
	}
	UIView *contentView = nil;
	for (UIView *subview in webView.scrollView.subviews) {
		NSString *clsName = NSStringFromClass([subview class]);
		if ([clsName hasPrefix:@"WKContent"]) {
			contentView = subview;
			break;
		}
	}
	if (contentView == nil) {
		return;
	}

	// Use `[contentView class]` rather than `object_getClass` so KVO-wrapped instances
	// still resolve to the underlying `WKContentView` class.
	Class contentClass = [contentView class];
	if (contentClass == Nil || contentClass == [UIView class] || contentClass == [UIResponder class]) {
		return;
	}
	NSString *clsName = NSStringFromClass(contentClass);
	if (clsName.length == 0 ||
		![clsName hasPrefix:@"WKContent"] ||
		[clsName hasPrefix:@"NSKVONotifying_"]) {
		return;
	}
	if ([duduPatchedContentViewClasses() containsObject:clsName]) {
		return;
	}
	[duduPatchedContentViewClasses() addObject:clsName];

	Method origMethod = class_getInstanceMethod(contentClass, @selector(inputAccessoryView));
	const char *types = origMethod != NULL ? method_getTypeEncoding(origMethod) : "@@:";
	class_replaceMethod(contentClass, @selector(inputAccessoryView), (IMP)duduNilInputAccessoryView, types);
}

} // namespace

// WebKit caches optional delegate selectors when the delegate is assigned.
@interface DuduNavigationDelegate : NSObject <WKNavigationDelegate>
@property (nonatomic, weak) id<WKNavigationDelegate> original;
+ (void)installOnWebView:(WKWebView *)webView;
@end

@implementation DuduNavigationDelegate
+ (void)installOnWebView:(WKWebView *)webView {
	id<WKNavigationDelegate> original = webView.navigationDelegate;
	if (original != nil && ![original isKindOfClass:[DuduNavigationDelegate class]]) {
		static char delegateKey;
		DuduNavigationDelegate *delegate = [[DuduNavigationDelegate alloc] init];
		delegate.original = original;
		webView.navigationDelegate = delegate;
		objc_setAssociatedObject(webView, &delegateKey, delegate, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
	}
}

- (BOOL)respondsToSelector:(SEL)selector {
	return [super respondsToSelector:selector] || [self.original respondsToSelector:selector];
}

- (id)forwardingTargetForSelector:(SEL)selector {
	return [self.original respondsToSelector:selector] ? self.original : [super forwardingTargetForSelector:selector];
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
	// Reload this view directly. Forwarding this callback too can schedule a second reload.
	[webView reload];
}
@end

@interface DuduNativeUiCoordinator : NSObject <WKScriptMessageHandler>
+ (instancetype)shared;
- (void)configureWebView:(WKWebView *)webView;
- (void)applyThemeToAllWindowsAndWebViews;
@end

@implementation DuduNativeUiCoordinator {
	NSHashTable<WKWebView *> *_registeredWebViews;
	UIColor *_bgColor;
	UIUserInterfaceStyle _uiStyle;
}

+ (instancetype)shared {
	static DuduNativeUiCoordinator *sInstance = nil;
	static dispatch_once_t onceToken;
	dispatch_once(&onceToken, ^{
		sInstance = [[DuduNativeUiCoordinator alloc] init];
	});
	return sInstance;
}

- (instancetype)init {
	self = [super init];
	if (self) {
		_registeredWebViews = [NSHashTable weakObjectsHashTable];
		NSUserDefaults *defaults = NSUserDefaults.standardUserDefaults;
		id savedDark = [defaults objectForKey:kDuduNativeThemeDarkKey];
		if (savedDark != nil) {
			BOOL isDark = [defaults boolForKey:kDuduNativeThemeDarkKey];
			NSString *savedBg = [defaults stringForKey:kDuduNativeThemeBgKey];
			_bgColor = duduColorFromCssString(savedBg) ?: duduDefaultThemeColor(isDark);
			_uiStyle = isDark ? UIUserInterfaceStyleDark : UIUserInterfaceStyleLight;
		} else {
			_bgColor = [UIColor systemBackgroundColor];
			_uiStyle = UIUserInterfaceStyleUnspecified;
		}
	}
	return self;
}

- (void)applyThemeToWindow:(UIWindow *)window {
	if (!duduIsAppContentWindow(window)) {
		return;
	}
	window.backgroundColor = _bgColor;
	if (window.rootViewController != nil && window.rootViewController.view != nil) {
		window.rootViewController.view.backgroundColor = _bgColor;
	}
	window.overrideUserInterfaceStyle = _uiStyle;
}

- (void)configureWebView:(WKWebView *)webView {
	if (webView == nil) {
		return;
	}
	if (![NSThread isMainThread]) {
		dispatch_async(dispatch_get_main_queue(), ^{
			[self configureWebView:webView];
		});
		return;
	}
	[DuduNavigationDelegate installOnWebView:webView];
	if (![_registeredWebViews containsObject:webView]) {
		[_registeredWebViews addObject:webView];
		@try {
			[webView.configuration.userContentController removeScriptMessageHandlerForName:@"duduNativeUi"];
		} @catch (__unused NSException *ex) {
		}
		@try {
			[webView.configuration.userContentController addScriptMessageHandler:self name:@"duduNativeUi"];
		} @catch (__unused NSException *ex) {
		}
	}
	webView.opaque = NO;
	webView.backgroundColor = _bgColor;
	webView.scrollView.backgroundColor = _bgColor;
	webView.scrollView.showsVerticalScrollIndicator = NO;
	webView.scrollView.showsHorizontalScrollIndicator = NO;
	webView.overrideUserInterfaceStyle = _uiStyle;
	[self applyThemeToWindow:webView.window];
	duduHideInputAccessoryViewForWebView(webView);
}

- (void)applyThemeToAllWindowsAndWebViews {
	if (![NSThread isMainThread]) {
		dispatch_async(dispatch_get_main_queue(), ^{
			[self applyThemeToAllWindowsAndWebViews];
		});
		return;
	}
	// Never iterate `UIWindowScene.windows` blindly here: UIKit places full-screen
	// transparent keyboard overlay windows (`UITextEffectsWindow`, `UIRemoteKeyboardWindow`)
	// in `scene.windows` above the app window. Only configure windows that directly host our
	// `WKWebView` (and pass `duduIsAppContentWindow`).
	for (WKWebView *webView in duduFindAllWebViews()) {
		[self configureWebView:webView];
	}
}

- (void)userContentController:(__unused WKUserContentController *)userContentController
	  didReceiveScriptMessage:(WKScriptMessage *)message {
	if (![message.name isEqualToString:@"duduNativeUi"]) {
		return;
	}
	if (![message.body isKindOfClass:[NSDictionary class]]) {
		return;
	}
	NSDictionary *dict = (NSDictionary *)message.body;
	NSString *action = [dict[@"action"] isKindOfClass:[NSString class]] ? dict[@"action"] : @"";
	if ([action isEqualToString:@"openUrl"]) {
		if (!message.frameInfo.isMainFrame || ![dict[@"url"] isKindOfClass:[NSString class]]) return;
		NSURL *url = [NSURL URLWithString:dict[@"url"]];
		NSString *scheme = url.scheme.lowercaseString;
		BOOL web = [scheme isEqualToString:@"https"] || [scheme isEqualToString:@"http"];
		if ((web && url.host.length > 0) || [scheme isEqualToString:@"mailto"]) {
			[UIApplication.sharedApplication openURL:url options:@{} completionHandler:nil];
		}
		return;
	}
	if ([action isEqualToString:@"dismissKeyboard"]) {
		if (!message.frameInfo.isMainFrame) return;
		WKWebView *targetWebView = message.webView;
		void (^dismiss)(void) = ^{
			if (targetWebView != nil) {
				[targetWebView endEditing:YES];
				return;
			}
			for (WKWebView *webView in duduFindAllWebViews()) {
				[webView endEditing:YES];
			}
		};
		if ([NSThread isMainThread]) {
			dismiss();
		} else {
			dispatch_async(dispatch_get_main_queue(), dismiss);
		}
		return;
	}
	if (![action isEqualToString:@"setTheme"]) {
		return;
	}
	BOOL isDark = [dict[@"dark"] respondsToSelector:@selector(boolValue)] ? [dict[@"dark"] boolValue] : YES;
	NSString *bgStr = [dict[@"background"] isKindOfClass:[NSString class]] ? dict[@"background"] : @"";
	UIColor *parsed = duduColorFromCssString(bgStr) ?: duduDefaultThemeColor(isDark);

	dispatch_async(dispatch_get_main_queue(), ^{
		self->_bgColor = parsed;
		self->_uiStyle = isDark ? UIUserInterfaceStyleDark : UIUserInterfaceStyleLight;
		NSUserDefaults *defaults = NSUserDefaults.standardUserDefaults;
		[defaults setBool:isDark forKey:kDuduNativeThemeDarkKey];
		if (bgStr.length > 0) {
			[defaults setObject:bgStr forKey:kDuduNativeThemeBgKey];
		}
		[self applyThemeToAllWindowsAndWebViews];
	});
}

@end

@interface DuduBonjourCoordinator : NSObject <NSNetServiceBrowserDelegate, NSNetServiceDelegate, WKScriptMessageHandler>
+ (instancetype)shared;
- (void)ensureStarted;
- (void)startOrRestartScan;
- (void)syncToWebViews;
- (void)syncToWebViewsForce:(BOOL)force;
@end

@implementation DuduBonjourCoordinator {
	NSNetServiceBrowser *_browser;
	NSMutableArray<NSNetService *> *_resolvingServices;
	NSMutableDictionary<NSString *, NSDictionary *> *_resolvedByKey;
	NSHashTable<WKWebView *> *_registeredWebViews;
	NSTimer *_bootSyncTimer;
	NSInteger _bootSyncTicks;
	NSTimeInterval _lastScanStartedAt;
	NSString *_lastSyncedSignature;
}

+ (instancetype)shared {
	static DuduBonjourCoordinator *sInstance = nil;
	static dispatch_once_t onceToken;
	dispatch_once(&onceToken, ^{
		sInstance = [[DuduBonjourCoordinator alloc] init];
	});
	return sInstance;
}

- (instancetype)init {
	self = [super init];
	if (self) {
		_resolvingServices = [NSMutableArray array];
		_resolvedByKey = [NSMutableDictionary dictionary];
		_registeredWebViews = [NSHashTable weakObjectsHashTable];
		_lastScanStartedAt = 0;
		_lastSyncedSignature = nil;
	}
	return self;
}

- (void)ensureStarted {
	if (![NSThread isMainThread]) {
		dispatch_async(dispatch_get_main_queue(), ^{
			[self ensureStarted];
		});
		return;
	}
	if (_browser == nil) {
		[self startOrRestartScan];
	} else {
		[self syncToWebViewsForce:YES];
	}
}

- (void)startOrRestartScan {
	if (![NSThread isMainThread]) {
		dispatch_async(dispatch_get_main_queue(), ^{
			[self startOrRestartScan];
		});
		return;
	}

	NSTimeInterval now = [NSDate timeIntervalSinceReferenceDate];
	if (_browser != nil && (now - _lastScanStartedAt) < 2.5) {
		[self syncToWebViewsForce:YES];
		return;
	}
	_lastScanStartedAt = now;

	if (_browser != nil) {
		[_browser stop];
		_browser.delegate = nil;
		_browser = nil;
	}
	for (NSNetService *svc in _resolvingServices) {
		[svc stop];
		svc.delegate = nil;
	}
	[_resolvingServices removeAllObjects];

	_browser = [[NSNetServiceBrowser alloc] init];
	_browser.includesPeerToPeer = YES;
	_browser.delegate = self;
	[_browser searchForServicesOfType:@"_dudu._tcp." inDomain:@"local."];

	[self syncToWebViewsForce:YES];
	[self scheduleBootSyncTimer];
}

- (void)scheduleBootSyncTimer {
	[_bootSyncTimer invalidate];
	_bootSyncTicks = 0;
	_bootSyncTimer = [NSTimer scheduledTimerWithTimeInterval:0.8
													  target:self
													selector:@selector(onBootSyncTick:)
													userInfo:nil
													 repeats:YES];
}

- (void)onBootSyncTick:(NSTimer *)timer {
	_bootSyncTicks += 1;
	[self syncToWebViewsForce:NO];
	if (_bootSyncTicks >= 10) {
		[timer invalidate];
		if (_bootSyncTimer == timer) {
			_bootSyncTimer = nil;
		}
	}
}

- (void)syncToWebViews {
	[self syncToWebViewsForce:NO];
}

- (void)syncToWebViewsForce:(BOOL)force {
	NSArray<WKWebView *> *webViews = duduFindAllWebViews();
	if (webViews.count == 0) {
		return;
	}

	BOOL registeredNewWebView = NO;
	for (WKWebView *webView in webViews) {
		[[DuduNativeUiCoordinator shared] configureWebView:webView];
		if (![_registeredWebViews containsObject:webView]) {
			[_registeredWebViews addObject:webView];
			registeredNewWebView = YES;
			@try {
				[webView.configuration.userContentController removeScriptMessageHandlerForName:@"duduDiscovery"];
			} @catch (__unused NSException *ex) {
			}
			@try {
				[webView.configuration.userContentController addScriptMessageHandler:self name:@"duduDiscovery"];
			} @catch (__unused NSException *ex) {
			}
		}
	}

	NSArray *hostsList = _resolvedByKey.allValues ?: @[];
	NSArray<NSString *> *localIps = duduCollectLocalIPv4s();
	NSString *hostsJson = duduSerializeJsonArray(hostsList);
	NSString *ipsJson = duduSerializeJsonArray(localIps);
	NSString *sig = [NSString stringWithFormat:@"%@|%@", hostsJson, ipsJson];

	if (!force && !registeredNewWebView && [_lastSyncedSignature isEqualToString:sig]) {
		return;
	}
	_lastSyncedSignature = sig;

	NSString *js = [NSString stringWithFormat:
		@"(function(hosts, ips) {"
		 "  if (!window.location || window.location.href === 'about:blank') return false;"
		 "  window.__DUDU_BONJOUR_HOSTS__ = hosts;"
		 "  window.__DUDU_LOCAL_IPV4S__ = ips;"
		 "  window.dispatchEvent(new CustomEvent('dudu:bonjour-hosts', { detail: { hosts: hosts, localIps: ips } }));"
		 "  return true;"
		 "})(%@, %@);",
		hostsJson,
		ipsJson
	];

	for (WKWebView *webView in webViews) {
		[webView evaluateJavaScript:js completionHandler:nil];
	}
}

- (void)userContentController:(__unused WKUserContentController *)userContentController
	  didReceiveScriptMessage:(WKScriptMessage *)message {
	if ([message.name isEqualToString:@"duduDiscovery"]) {
		NSString *cmd = [message.body isKindOfClass:[NSString class]] ? (NSString *)message.body : @"sync";
		if ([cmd isEqualToString:@"scanQr"]) {
			dispatch_async(dispatch_get_main_queue(), ^{
				UIViewController *topVC = duduTopViewController();
				if (topVC == nil || [topVC isKindOfClass:[DuduQrScannerViewController class]]) {
					return;
				}
				DuduQrScannerViewController *scanner = [[DuduQrScannerViewController alloc] init];
				scanner.modalPresentationStyle = UIModalPresentationFullScreen;
				scanner.onCodeScanned = ^(NSString *scanned) {
					duduDispatchQrStringToWebViews(scanned);
				};
				[topVC presentViewController:scanner animated:YES completion:nil];
			});
		} else if ([cmd isEqualToString:@"sync"]) {
			[self ensureStarted];
		} else {
			[self startOrRestartScan];
		}
	}
}

- (void)netServiceBrowser:(NSNetServiceBrowser *)browser
			 didNotSearch:(__unused NSDictionary<NSString *, NSNumber *> *)errorDict {
	if (_browser == browser) {
		_browser.delegate = nil;
		_browser = nil;
		_lastScanStartedAt = 0;
	}
}

- (void)netServiceBrowser:(__unused NSNetServiceBrowser *)browser
		   didFindService:(NSNetService *)service
			   moreComing:(BOOL)moreComing {
	if (service == nil) {
		return;
	}
	if (![_resolvingServices containsObject:service]) {
		[_resolvingServices addObject:service];
	}
	service.delegate = self;
	[service resolveWithTimeout:5.0];
	if (!moreComing) {
		[self syncToWebViewsForce:NO];
	}
}

- (void)netServiceBrowser:(__unused NSNetServiceBrowser *)browser
		 didRemoveService:(NSNetService *)service
			   moreComing:(BOOL)moreComing {
	if (service.name.length > 0) {
		[_resolvedByKey removeObjectForKey:service.name];
	}
	[_resolvingServices removeObject:service];
	if (!moreComing) {
		[self syncToWebViewsForce:YES];
	}
}

static NSString *duduIpv4Slash24Prefix(NSString *ip) {
	NSArray<NSString *> *parts = [ip componentsSeparatedByString:@"."];
	if (parts.count != 4) {
		return nil;
	}
	return [NSString stringWithFormat:@"%@.%@.%@", parts[0], parts[1], parts[2]];
}

static BOOL duduIsRfc1918Ipv4(NSString *ip) {
	NSArray<NSString *> *parts = [ip componentsSeparatedByString:@"."];
	if (parts.count != 4) {
		return NO;
	}
	NSInteger first = [parts[0] integerValue];
	NSInteger second = [parts[1] integerValue];
	if (first == 10) {
		return YES;
	}
	if (first == 192 && second == 168) {
		return YES;
	}
	if (first == 172 && second >= 16 && second <= 31) {
		return YES;
	}
	return NO;
}

- (void)netServiceDidResolveAddress:(NSNetService *)sender {
	NSString *svcName = sender.name ?: @"";
	NSString *rawHost = sender.hostName ?: @"";
	while ([rawHost hasSuffix:@"."]) {
		rawHost = [rawHost substringToIndex:rawHost.length - 1];
	}
	NSInteger port = sender.port > 0 ? sender.port : 7341;

	NSString *txtHost = nil;
	NSData *txtData = sender.TXTRecordData;
	if (txtData.length > 0) {
		NSDictionary<NSString *, NSData *> *txtDict = [NSNetService dictionaryFromTXTRecordData:txtData];
		NSData *hostBytes = txtDict[@"host"];
		if ([hostBytes isKindOfClass:[NSData class]] && hostBytes.length > 0) {
			txtHost = [[NSString alloc] initWithData:hostBytes encoding:NSUTF8StringEncoding];
		}
	}

	NSArray<NSString *> *localIps = duduCollectLocalIPv4s();
	NSMutableSet<NSString *> *localPrefixes = [NSMutableSet set];
	for (NSString *lip in localIps) {
		NSString *p = duduIpv4Slash24Prefix(lip);
		if (p.length > 0) {
			[localPrefixes addObject:p];
		}
	}

	NSString *sameSubnetIpv4 = nil;
	NSString *rfc1918Ipv4 = nil;
	NSString *fallbackIpv4 = nil;
	for (NSData *addrData in sender.addresses) {
		if (addrData.length < sizeof(struct sockaddr_in)) {
			continue;
		}
		const struct sockaddr *sa = (const struct sockaddr *)addrData.bytes;
		if (sa->sa_family != AF_INET) {
			continue;
		}
		const struct sockaddr_in *sin = (const struct sockaddr_in *)sa;
		char buf[INET_ADDRSTRLEN] = {0};
		if (inet_ntop(AF_INET, &sin->sin_addr, buf, sizeof(buf)) == NULL) {
			continue;
		}
		NSString *ip = [NSString stringWithUTF8String:buf];
		if (ip.length == 0 || [ip hasPrefix:@"127."] || [ip hasPrefix:@"169.254."]) {
			continue;
		}
		NSString *prefix = duduIpv4Slash24Prefix(ip);
		if (sameSubnetIpv4 == nil && prefix.length > 0 && [localPrefixes containsObject:prefix]) {
			sameSubnetIpv4 = ip;
		}
		if (rfc1918Ipv4 == nil && duduIsRfc1918Ipv4(ip)) {
			rfc1918Ipv4 = ip;
		}
		if (fallbackIpv4 == nil) {
			fallbackIpv4 = ip;
		}
	}
	NSString *bestIpv4 = sameSubnetIpv4 ?: (rfc1918Ipv4 ?: fallbackIpv4);

	NSString *effectiveHost = rawHost.length > 0 ? rawHost : (txtHost.length > 0 ? txtHost : @"");
	NSString *key = svcName.length > 0 ? svcName : (bestIpv4 ?: effectiveHost);
	if (key.length > 0 && (bestIpv4.length > 0 || effectiveHost.length > 0)) {
		_resolvedByKey[key] = @{
			@"name": svcName.length > 0 ? svcName : effectiveHost,
			@"hostName": effectiveHost,
			@"ipv4": bestIpv4 ?: @"",
			@"port": @(port),
		};
	}

	[self syncToWebViewsForce:YES];
}

- (void)netService:(NSNetService *)sender didNotResolve:(__unused NSDictionary<NSString *, NSNumber *> *)errorDict {
	[_resolvingServices removeObject:sender];
}

@end

namespace {

static void duduDeliverPendingURL(uint64_t expectedSeq, int attemptsLeft) {
	if (expectedSeq != gDeepLinkSeq || gPendingDeepLinkUrl.length == 0) {
		return;
	}

	NSArray<WKWebView *> *webViews = duduFindAllWebViews();
	if (webViews.count == 0) {
		if (attemptsLeft > 0) {
			dispatch_after(
				dispatch_time(DISPATCH_TIME_NOW, (int64_t)(80 * NSEC_PER_MSEC)),
				dispatch_get_main_queue(),
				^{
					duduDeliverPendingURL(expectedSeq, attemptsLeft - 1);
				}
			);
		}
		return;
	}

	NSString *quotedUrl = duduJsonQuoteString(gPendingDeepLinkUrl);
	NSString *js = [NSString stringWithFormat:
		@"(function(u, seq) {"
		 "  if (!window.location || window.location.href === 'about:blank') return false;"
		 "  window.__DUDU_INITIAL_DEEP_LINK__ = u;"
		 "  window.__DUDU_PENDING_DEEP_LINK_SEQ__ = seq;"
		 "  if (window.__DUDU_DEEP_LINK_ACK_SEQ__ === seq) return true;"
		 "  if (window.__DUDU_DEEP_LINK_LISTENER_READY__) {"
		 "    window.__DUDU_DEEP_LINK_ACK_SEQ__ = seq;"
		 "    window.dispatchEvent(new CustomEvent('dudu:deep-link', { detail: u }));"
		 "    return true;"
		 "  }"
		 "  return false;"
		 "})(%@, %llu);",
		quotedUrl,
		(unsigned long long)expectedSeq
	];

	__block BOOL anyAcked = NO;
	__block NSUInteger remaining = webViews.count;

	for (WKWebView *webView in webViews) {
		[webView evaluateJavaScript:js completionHandler:^(id result, NSError *error) {
			if (error == nil && [result respondsToSelector:@selector(boolValue)] && [result boolValue]) {
				anyAcked = YES;
			}
			remaining -= 1;
			if (remaining == 0 && !anyAcked && attemptsLeft > 0 && expectedSeq == gDeepLinkSeq) {
				dispatch_after(
					dispatch_time(DISPATCH_TIME_NOW, (int64_t)(100 * NSEC_PER_MSEC)),
					dispatch_get_main_queue(),
					^{
						duduDeliverPendingURL(expectedSeq, attemptsLeft - 1);
					}
				);
			}
		}];
	}
}

static void duduEnqueueDeepLinkURL(NSURL *url) {
	if (url == nil) {
		return;
	}
	NSString *scheme = [url.scheme lowercaseString];
	if (![scheme isEqualToString:@"dudu"]) {
		return;
	}
	NSString *absolute = url.absoluteString;
	if (absolute.length == 0) {
		return;
	}

	void (^enqueueOnMain)(void) = ^{
		NSTimeInterval now = [NSDate timeIntervalSinceReferenceDate];
		if (gLastEnqueuedUrl != nil &&
			[absolute isEqualToString:gLastEnqueuedUrl] &&
			(now - gLastEnqueuedTime) < 0.8) {
			duduDeliverPendingURL(gDeepLinkSeq, 45);
			return;
		}
		gLastEnqueuedUrl = [absolute copy];
		gLastEnqueuedTime = now;
		gPendingDeepLinkUrl = [absolute copy];
		gDeepLinkSeq += 1;
		duduDeliverPendingURL(gDeepLinkSeq, 45);
	};

	if ([NSThread isMainThread]) {
		enqueueOnMain();
	} else {
		dispatch_async(dispatch_get_main_queue(), enqueueOnMain);
	}
}

static void duduDispatchQrStringToWebViews(NSString *rawScanned) {
	if (rawScanned == nil || rawScanned.length == 0) {
		return;
	}
	if ([[rawScanned lowercaseString] hasPrefix:@"dudu://"]) {
		NSURL *u = [NSURL URLWithString:rawScanned];
		if (u != nil) {
			duduEnqueueDeepLinkURL(u);
			return;
		}
	}
	NSArray<WKWebView *> *webViews = duduFindAllWebViews();
	NSString *quoted = duduJsonQuoteString(rawScanned);
	NSString *js = [NSString stringWithFormat:
		@"(function(s) {"
		 "  window.dispatchEvent(new CustomEvent('dudu:deep-link', { detail: s }));"
		 "  return true;"
		 "})(%@);",
		quoted
	];
	for (WKWebView *wv in webViews) {
		[wv evaluateJavaScript:js completionHandler:nil];
	}
}

static NSMutableSet<NSString *> *duduPatchedDelegateClasses() {
	static NSMutableSet<NSString *> *sPatched = nil;
	static dispatch_once_t onceToken;
	dispatch_once(&onceToken, ^{
		sPatched = [NSMutableSet set];
	});
	return sPatched;
}

typedef BOOL (*DuduOpenURLImpFn)(
	id,
	SEL,
	UIApplication *,
	NSURL *,
	NSDictionary<UIApplicationOpenURLOptionsKey, id> *
);

static void duduEnsureAppDelegateOpenURLHook(id<UIApplicationDelegate> delegate) {
	if (delegate == nil) {
		return;
	}
	Class cls = [delegate class];
	NSString *clsName = NSStringFromClass(cls);
	if (clsName.length == 0 || [duduPatchedDelegateClasses() containsObject:clsName]) {
		return;
	}
	[duduPatchedDelegateClasses() addObject:clsName];

	SEL openSel = @selector(application:openURL:options:);
	Method existingMethod = class_getInstanceMethod(cls, openSel);
	if (existingMethod == NULL) {
		IMP addedImp = imp_implementationWithBlock(^BOOL(
			id _self,
			UIApplication *_app,
			NSURL *url,
			NSDictionary<UIApplicationOpenURLOptionsKey, id> *_options
		) {
			(void)_self;
			(void)_app;
			(void)_options;
			duduEnqueueDeepLinkURL(url);
			return [[url.scheme lowercaseString] isEqualToString:@"dudu"];
		});
		class_addMethod(cls, openSel, addedImp, "B@:@@@");
	} else {
		IMP origImp = method_getImplementation(existingMethod);
		const char *types = method_getTypeEncoding(existingMethod) ?: "B@:@@@";
		IMP wrappedImp = imp_implementationWithBlock(^BOOL(
			id selfObj,
			UIApplication *app,
			NSURL *url,
			NSDictionary<UIApplicationOpenURLOptionsKey, id> *options
		) {
			duduEnqueueDeepLinkURL(url);
			BOOL origHandled = ((DuduOpenURLImpFn)origImp)(selfObj, openSel, app, url, options);
			if ([[url.scheme lowercaseString] isEqualToString:@"dudu"]) {
				return YES;
			}
			return origHandled;
		});
		if (!class_addMethod(cls, openSel, wrappedImp, types)) {
			method_setImplementation(existingMethod, wrappedImp);
		}
	}
}

typedef void (*DuduSceneWillConnectImpFn)(
	id,
	SEL,
	UIScene *,
	UISceneSession *,
	UISceneConnectionOptions *
);

typedef void (*DuduSceneOpenURLContextsImpFn)(
	id,
	SEL,
	UIScene *,
	NSSet<UIOpenURLContext *> *
);

static void duduEnsureSceneDelegateOpenURLHook(id<UISceneDelegate> sceneDelegate) {
	if (sceneDelegate == nil) {
		return;
	}
	Class cls = [sceneDelegate class];
	NSString *key = [NSString stringWithFormat:@"scene:%@", NSStringFromClass(cls)];
	if ([duduPatchedDelegateClasses() containsObject:key]) {
		return;
	}
	[duduPatchedDelegateClasses() addObject:key];

	SEL connectSel = @selector(scene:willConnectToSession:options:);
	Method existingConnect = class_getInstanceMethod(cls, connectSel);
	if (existingConnect == NULL) {
		IMP addedConnectImp = imp_implementationWithBlock(^void(
			id _self,
			UIScene *_scene,
			UISceneSession *_session,
			UISceneConnectionOptions *connectionOptions
		) {
			(void)_self;
			(void)_scene;
			(void)_session;
			for (UIOpenURLContext *ctx in connectionOptions.URLContexts) {
				duduEnqueueDeepLinkURL(ctx.URL);
			}
		});
		class_addMethod(cls, connectSel, addedConnectImp, "v@:@@@");
	} else {
		IMP origConnectImp = method_getImplementation(existingConnect);
		const char *connectTypes = method_getTypeEncoding(existingConnect) ?: "v@:@@@";
		IMP wrappedConnectImp = imp_implementationWithBlock(^void(
			id selfObj,
			UIScene *scene,
			UISceneSession *session,
			UISceneConnectionOptions *connectionOptions
		) {
			((DuduSceneWillConnectImpFn)origConnectImp)(selfObj, connectSel, scene, session, connectionOptions);
			for (UIOpenURLContext *ctx in connectionOptions.URLContexts) {
				duduEnqueueDeepLinkURL(ctx.URL);
			}
		});
		if (!class_addMethod(cls, connectSel, wrappedConnectImp, connectTypes)) {
			method_setImplementation(existingConnect, wrappedConnectImp);
		}
	}

	SEL sceneSel = @selector(scene:openURLContexts:);
	Method existingMethod = class_getInstanceMethod(cls, sceneSel);
	if (existingMethod == NULL) {
		IMP addedImp = imp_implementationWithBlock(^void(
			id _self,
			UIScene *_scene,
			NSSet<UIOpenURLContext *> *urlContexts
		) {
			(void)_self;
			(void)_scene;
			for (UIOpenURLContext *ctx in urlContexts) {
				duduEnqueueDeepLinkURL(ctx.URL);
			}
		});
		class_addMethod(cls, sceneSel, addedImp, "v@:@@");
	} else {
		IMP origImp = method_getImplementation(existingMethod);
		const char *types = method_getTypeEncoding(existingMethod) ?: "v@:@@";
		IMP wrappedImp = imp_implementationWithBlock(^void(
			id selfObj,
			UIScene *scene,
			NSSet<UIOpenURLContext *> *urlContexts
		) {
			for (UIOpenURLContext *ctx in urlContexts) {
				duduEnqueueDeepLinkURL(ctx.URL);
			}
			((DuduSceneOpenURLContextsImpFn)origImp)(selfObj, sceneSel, scene, urlContexts);
		});
		if (!class_addMethod(cls, sceneSel, wrappedImp, types)) {
			method_setImplementation(existingMethod, wrappedImp);
		}
	}
}

typedef void (*DuduSetDelegateImpFn)(id, SEL, id<UIApplicationDelegate>);
typedef void (*DuduSetSceneDelegateImpFn)(id, SEL, id<UISceneDelegate>);

static void duduInstallDeepLinkForwarder() {
	static dispatch_once_t onceToken;
	dispatch_once(&onceToken, ^{
		SEL setDelegateSel = @selector(setDelegate:);
		Method setDelegateMethod = class_getInstanceMethod([UIApplication class], setDelegateSel);
		if (setDelegateMethod != NULL) {
			IMP origSetDelegateImp = method_getImplementation(setDelegateMethod);
			IMP wrappedSetDelegateImp = imp_implementationWithBlock(^void(
				id appObj,
				id<UIApplicationDelegate> delegate
			) {
				duduEnsureAppDelegateOpenURLHook(delegate);
				((DuduSetDelegateImpFn)origSetDelegateImp)(appObj, setDelegateSel, delegate);
			});
			method_setImplementation(setDelegateMethod, wrappedSetDelegateImp);
		}

		Method setSceneDelegateMethod = class_getInstanceMethod([UIScene class], setDelegateSel);
		if (setSceneDelegateMethod != NULL) {
			IMP origSetSceneImp = method_getImplementation(setSceneDelegateMethod);
			IMP wrappedSetSceneImp = imp_implementationWithBlock(^void(
				id sceneObj,
				id<UISceneDelegate> sceneDelegate
			) {
				duduEnsureSceneDelegateOpenURLHook(sceneDelegate);
				((DuduSetSceneDelegateImpFn)origSetSceneImp)(sceneObj, setDelegateSel, sceneDelegate);
			});
			method_setImplementation(setSceneDelegateMethod, wrappedSetSceneImp);
		}

		NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;

		[nc addObserverForName:UIApplicationDidFinishLaunchingNotification
						object:nil
						 queue:[NSOperationQueue mainQueue]
					usingBlock:^(NSNotification *note) {
			observeGatewayNetworkPath();
			duduEnsureAppDelegateOpenURLHook(UIApplication.sharedApplication.delegate);
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
			id rawLaunchUrl = note.userInfo[UIApplicationLaunchOptionsURLKey];
#pragma clang diagnostic pop
			if ([rawLaunchUrl isKindOfClass:[NSURL class]]) {
				duduEnqueueDeepLinkURL((NSURL *)rawLaunchUrl);
			}
			[[DuduBonjourCoordinator shared] ensureStarted];
		}];

		[nc addObserverForName:UISceneWillConnectNotification
						object:nil
						 queue:[NSOperationQueue mainQueue]
					usingBlock:^(NSNotification *note) {
			if ([note.object isKindOfClass:[UIScene class]]) {
				UIScene *scene = (UIScene *)note.object;
				duduEnsureSceneDelegateOpenURLHook(scene.delegate);
			}
		}];

		[nc addObserverForName:UIApplicationDidBecomeActiveNotification
						object:nil
						 queue:[NSOperationQueue mainQueue]
					usingBlock:^(__unused NSNotification *note) {
			notifyGatewayActive();
			if (gPendingDeepLinkUrl.length > 0) {
				duduDeliverPendingURL(gDeepLinkSeq, 15);
			}
			[[DuduBonjourCoordinator shared] ensureStarted];
			[[DuduNativeUiCoordinator shared] applyThemeToAllWindowsAndWebViews];
		}];

		NSString *envInitialUrl = NSProcessInfo.processInfo.environment[@"DUDU_INITIAL_URL"];
		if (envInitialUrl.length > 0) {
			NSURL *parsedEnvUrl = [NSURL URLWithString:envInitialUrl];
			if (parsedEnvUrl != nil) {
				duduEnqueueDeepLinkURL(parsedEnvUrl);
			}
		}
	});
}

typedef void (*DuduDidMoveToWindowImpFn)(id, SEL);

static void duduInstallWebViewChromeHooks() {
	static dispatch_once_t onceToken;
	dispatch_once(&onceToken, ^{
		SEL moveSel = @selector(didMoveToWindow);
		Method moveMethod = class_getInstanceMethod([WKWebView class], moveSel);
		if (moveMethod != NULL) {
			IMP origMoveImp = method_getImplementation(moveMethod);
			const char *types = method_getTypeEncoding(moveMethod) ?: "v@:";
			IMP wrappedMoveImp = imp_implementationWithBlock(^void(id selfObj) {
				((DuduDidMoveToWindowImpFn)origMoveImp)(selfObj, moveSel);
				if ([selfObj isKindOfClass:[WKWebView class]]) {
					WKWebView *wv = (WKWebView *)selfObj;
					if (wv.window != nil) {
						[[DuduNativeUiCoordinator shared] configureWebView:wv];
					}
				}
			});
			if (!class_addMethod([WKWebView class], moveSel, wrappedMoveImp, types)) {
				method_setImplementation(moveMethod, wrappedMoveImp);
			}
		}
	});
}

} // namespace

int main(int argc, char * argv[]) {
	(void)argc;
	(void)argv;
	duduInstallDeepLinkForwarder();
	duduInstallWebViewChromeHooks();
	ffi::start_app();
	return 0;
}
