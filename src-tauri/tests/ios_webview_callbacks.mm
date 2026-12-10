// Link with the native shell compiled with -Dmain=shell_main.
#import <WebKit/WebKit.h>
#import <UIKit/UIKit.h>
#import <objc/runtime.h>
#include <cassert>

extern "C" void start_app() {}

@interface DuduNavigationDelegate : NSObject
+ (void)installOnWebView:(WKWebView *)webView;
@end

@interface ProbeView : NSObject
@property (nonatomic, weak) id<WKNavigationDelegate> navigationDelegate;
@property (nonatomic) NSUInteger reloads;
@property (nonatomic) NSUInteger endEditingCalls;
@end
@implementation ProbeView
- (WKNavigation *)reload {
	self.reloads++;
	return nil;
}
- (BOOL)endEditing:(BOOL)force {
	if (force) {
		self.endEditingCalls++;
	}
	return YES;
}
@end

@interface ProbeDelegate : NSObject <WKNavigationDelegate>
@property (nonatomic) NSUInteger finishes;
@end
@implementation ProbeDelegate
- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
	self.finishes++;
}
- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
	[webView reload];
}
@end

@interface DuduNativeUiCoordinator : NSObject <WKScriptMessageHandler>
@end

@interface ProbeApplication : NSObject
@property (nonatomic, strong) NSMutableArray<NSURL *> *opened;
@end
@implementation ProbeApplication
- (void)openURL:(NSURL *)url options:(NSDictionary *)options completionHandler:(void (^)(BOOL))completion {
	[self.opened addObject:url];
}
@end

@interface ProbeMessage : NSObject
@property (nonatomic, copy) NSDictionary *body;
@property (nonatomic) BOOL isMainFrame;
@property (nonatomic, strong) id webView;
@end
@implementation ProbeMessage
- (NSString *)name { return @"duduNativeUi"; }
- (id)frameInfo { return self; }
@end

static void checkDismissKeyboard() {
	DuduNativeUiCoordinator *coordinator = [DuduNativeUiCoordinator new];
	WKUserContentController *controller = [WKUserContentController new];
	ProbeView *view = [ProbeView new];
	ProbeMessage *message = [ProbeMessage new];
	message.webView = view;
	message.body = @{@"action": @"dismissKeyboard"};

	message.isMainFrame = NO;
	[coordinator userContentController:controller didReceiveScriptMessage:(WKScriptMessage *)message];
	assert(view.endEditingCalls == 0);

	message.isMainFrame = YES;
	[coordinator userContentController:controller didReceiveScriptMessage:(WKScriptMessage *)message];
	assert(view.endEditingCalls == 1);
}

static void checkExternalLinks() {
	// Substitute the system opener in this test process so no external app is launched.
	DuduNativeUiCoordinator *coordinator = [DuduNativeUiCoordinator new];
	WKUserContentController *controller = [WKUserContentController new];
	ProbeApplication *app = [ProbeApplication new];
	app.opened = [NSMutableArray array];
	Method method = class_getClassMethod([UIApplication class], @selector(sharedApplication));
	IMP stub = imp_implementationWithBlock(^id(id receiver) { return app; });
	IMP original = method_setImplementation(method, stub);
	ProbeMessage *message = [ProbeMessage new];
	message.isMainFrame = YES;
	for (NSString *url in @[@"https://example.org/guide", @"mailto:reader@example.org", @"file:///sample", @"custom:action"]) {
		message.body = @{@"action": @"openUrl", @"url": url};
		[coordinator userContentController:controller didReceiveScriptMessage:(WKScriptMessage *)message];
	}
	message.isMainFrame = NO;
	message.body = @{@"action": @"openUrl", @"url": @"https://example.org/frame"};
	[coordinator userContentController:controller didReceiveScriptMessage:(WKScriptMessage *)message];

	method_setImplementation(method, original);
	imp_removeBlock(stub);
	NSArray *expected = @[@"https://example.org/guide", @"mailto:reader@example.org"];
	assert([[app.opened valueForKey:@"absoluteString"] isEqualToArray:expected]);
}

int main() {
	@autoreleasepool {
		ProbeView *view = [ProbeView new];
		WKWebView *webView = (WKWebView *)view;
		ProbeDelegate *original = [ProbeDelegate new];
		view.navigationDelegate = original;
		[DuduNavigationDelegate installOnWebView:webView];
		id<WKNavigationDelegate> recovery = view.navigationDelegate;
		assert(recovery && recovery != original);
		[DuduNavigationDelegate installOnWebView:webView];
		assert(view.navigationDelegate == recovery);
		assert([recovery respondsToSelector:@selector(webView:didFinishNavigation:)]);
		[recovery webView:webView didFinishNavigation:nil];
		assert(original.finishes == 1);
		[recovery webViewWebContentProcessDidTerminate:webView];
		assert(view.reloads == 1);
		checkExternalLinks();
		checkDismissKeyboard();
	}
}
