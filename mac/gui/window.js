// Native macOS window for the patcher page (JavaScript for Automation):
//   osascript -l JavaScript window.js <url> <title> [icon.icns]
// A WKWebView in an NSWindow, with the standard Edit menu (so copy/paste work
// in the page's fields) and Quit. Closing the window ends this process, which
// tells patch-mac.mjs the window is gone.
ObjC.import('Cocoa');
ObjC.import('WebKit');

function menuItem(title, action, key) {
    return $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent(title, action, key || '');
}

function run(argv) {
    const url = argv[0];
    const title = argv[1] || 'Claude RTL';
    const app = $.NSApplication.sharedApplication;
    app.setActivationPolicy($.NSApplicationActivationPolicyRegular);
    if (argv[2]) {
        const icon = $.NSImage.alloc.initWithContentsOfFile(argv[2]);
        if (icon && !icon.isNil()) app.applicationIconImage = icon;
    }

    ObjC.registerSubclass({
        name: 'ClaudeRtlAppDelegate',
        protocols: ['NSApplicationDelegate'],
        methods: {
            'applicationShouldTerminateAfterLastWindowClosed:': {
                types: ['bool', ['id']],
                implementation: function () { return true; },
            },
        },
    });
    const delegate = $.ClaudeRtlAppDelegate.alloc.init;
    app.delegate = delegate;

    // Menus: app (Quit) and Edit (undo / cut / copy / paste / select all).
    const main = $.NSMenu.alloc.init;
    const appItem = menuItem('', null);
    const appMenu = $.NSMenu.alloc.init;
    appMenu.addItem(menuItem('Quit', 'terminate:', 'q'));
    appItem.submenu = appMenu;
    main.addItem(appItem);
    const editItem = menuItem('Edit', null);
    const edit = $.NSMenu.alloc.initWithTitle('Edit');
    edit.addItem(menuItem('Undo', 'undo:', 'z'));
    edit.addItem(menuItem('Redo', 'redo:', 'Z'));
    edit.addItem($.NSMenuItem.separatorItem);
    edit.addItem(menuItem('Cut', 'cut:', 'x'));
    edit.addItem(menuItem('Copy', 'copy:', 'c'));
    edit.addItem(menuItem('Paste', 'paste:', 'v'));
    edit.addItem(menuItem('Select All', 'selectAll:', 'a'));
    editItem.submenu = edit;
    main.addItem(editItem);
    app.mainMenu = main;

    const rect = $.NSMakeRect(0, 0, 940, 820);
    const style = $.NSWindowStyleMaskTitled | $.NSWindowStyleMaskClosable |
        $.NSWindowStyleMaskMiniaturizable | $.NSWindowStyleMaskResizable;
    const win = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer(rect, style, $.NSBackingStoreBuffered, false);
    win.title = title;
    win.minSize = $.NSMakeSize(720, 560);
    win.releasedWhenClosed = false;

    const web = $.WKWebView.alloc.initWithFrameConfiguration(rect, $.WKWebViewConfiguration.alloc.init);
    web.loadRequest($.NSURLRequest.requestWithURL($.NSURL.URLWithString(url)));
    win.contentView = web;
    win.center;
    win.makeKeyAndOrderFront(null);
    app.activateIgnoringOtherApps(true);
    app.run;
}
