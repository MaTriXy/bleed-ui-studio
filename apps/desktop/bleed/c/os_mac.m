#import <Cocoa/Cocoa.h>
#include "os_abi.h"

static NSString *utf8(const uint8_t *s, size_t n) {
    return n ? [[NSString alloc] initWithBytes:s length:n encoding:NSUTF8StringEncoding] : @"";
}

uint32_t bd_os_open_url(const uint8_t *url, size_t n) {
    @autoreleasepool {
        NSURL *u = [NSURL URLWithString:utf8(url, n)];
        return u.host.length && !u.user && !u.password &&
            ([u.scheme isEqualToString:@"https"] || [u.scheme isEqualToString:@"http"]) &&
            [NSWorkspace.sharedWorkspace openURL:u];
    }
}

static NSSavePanel *panel;
static NSArray<NSURL *> *files;
static NSUInteger current;

uint32_t bd_os_dialog(uint32_t kind, uint32_t multiple, const uint8_t *name, size_t n, const uint8_t *accept, size_t a) {
    @autoreleasepool {
        if (panel) return 0;
        files = nil;
        current = 0;
        if (kind == 2) {
            panel = NSSavePanel.savePanel;
            panel.nameFieldStringValue = utf8(name, n).lastPathComponent;
        } else {
            NSOpenPanel *open = NSOpenPanel.openPanel;
            open.canChooseDirectories = kind == 1;
            open.canChooseFiles = kind == 0;
            open.allowsMultipleSelection = multiple && !kind;
            open.resolvesAliases = NO;
            if (!kind && a) {
                NSMutableArray<NSString *> *extensions = [NSMutableArray array];
                for (NSString *pattern in [utf8(accept, a) componentsSeparatedByString:@";"]) {
                    if ([pattern hasPrefix:@"*."] && pattern.length > 2) [extensions addObject:[pattern substringFromIndex:2]];
                }
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
                if (extensions.count) open.allowedFileTypes = extensions;
#pragma clang diagnostic pop
            }
            panel = open;
        }
        [panel beginWithCompletionHandler:^(NSModalResponse result) {
            if (result == NSModalResponseOK) {
                files = kind == 2 ? @[panel.URL] : ((NSOpenPanel *)panel).URLs;
            }
            panel = nil;
        }];
        return 1;
    }
}

int32_t bd_os_next_path(uint8_t *out, size_t cap) {
    @autoreleasepool {
        if (panel) return -1;
        while (current < files.count) {
            NSURL *url = files[current++];
            NSData *path = [url.path dataUsingEncoding:NSUTF8StringEncoding];
            if (url.isFileURL && path.length && path.length <= cap) {
                memcpy(out, path.bytes, path.length);
                return (int32_t)path.length;
            }
        }
        files = nil;
        return 0;
    }
}

static NSString *type_for(uint32_t k) {
    switch (k) {
    case 0: return NSPasteboardTypeString;
    case 1: return NSPasteboardTypeHTML;
    case 2: return @"public.svg-image";
    default: return NSPasteboardTypePNG;
    }
}

uint32_t bd_os_clip_write(const uint8_t *text, size_t t, const uint8_t *html, size_t h,
                          const uint8_t *svg, size_t s, const uint8_t *png, size_t p) {
    @autoreleasepool {
        NSPasteboard *pb = NSPasteboard.generalPasteboard;
        [pb clearContents];
        const uint8_t *data[] = {text, html, svg, png};
        const size_t sizes[] = {t, h, s, p};
        BOOL ok = NO;
        for (unsigned i = 0; i < 4; i++) if (sizes[i]) {
            ok |= [pb setData:[NSData dataWithBytes:data[i] length:sizes[i]] forType:type_for(i)];
        }
        return ok;
    }
}

uint32_t bd_os_clip_read(uint32_t k, uint8_t *out, size_t cap) {
    @autoreleasepool {
        NSPasteboard *pb = NSPasteboard.generalPasteboard;
        NSData *d = k == 0 ? [[pb stringForType:NSPasteboardTypeString] dataUsingEncoding:NSUTF8StringEncoding] :
                             [pb dataForType:type_for(k)];
        if (d.length > UINT32_MAX) return 0;
        if (d.length && d.length <= cap) memcpy(out, d.bytes, d.length);
        return (uint32_t)d.length;
    }
}

void bd_os_pump(void) {}
