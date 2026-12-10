/**
 * Windows Text Edit Monitor
 *
 * Uses UI Automation to monitor the focused text field for value changes.
 * Outputs "CHANGED:<value>" to stdout when the text changes.
 * Exits after a timeout or on receiving a termination signal.
 *
 * Protocol (stdout):
 *   INITIAL_VALUE:<text>  - Initial text field value
 *   INITIAL_VALUE_B64:<base64> - Initial text field value (multiline)
 *   CHANGED:<text>        - Text field value after a change
 *   CHANGED_B64:<base64>  - Text field value after a change (multiline)
 *   EDITABLE              - Focused element is writable with no live selection (--probe-editable)
 *   NOT_EDITABLE          - Focused element is not safely writable
 *   NO_ELEMENT            - Could not get focused element
 *   NO_VALUE              - Focused element has no text value
 *
 * Input (stdin):
 *   First line: original pasted text (informational)
 *
 * Compile:
 *   cl /O2 windows-text-monitor.c /Fe:windows-text-monitor.exe ole32.lib oleaut32.lib bcrypt.lib user32.lib kernel32.lib
 *   or: gcc -O2 windows-text-monitor.c -o windows-text-monitor.exe -lole32 -loleaut32 -luuid -lbcrypt -luser32 -lkernel32
 */

#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <inttypes.h>
#include <string.h>
#include <signal.h>
#include <wchar.h>
#include <io.h>
#include <fcntl.h>

#define COBJMACROS
#include <windows.h>
#include <oleauto.h>
#include <uiautomation.h>
#include <bcrypt.h>
#define TIMEOUT_MS 30000
#define POLL_INTERVAL_MS 500
#define MAX_OUTPUT_CHARS 10240

static volatile int running = 1;
static const char BASE64_TABLE[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

void signal_handler(int sig) {
    (void)sig;
    running = 0;
}

char *base64_encode(const unsigned char *data, size_t len) {
    size_t out_len = 4 * ((len + 2) / 3);
    char *out = (char *)malloc(out_len + 1);
    if (!out) return NULL;

    size_t i = 0, j = 0;
    while (i < len) {
        unsigned int octet_a = i < len ? data[i++] : 0;
        unsigned int octet_b = i < len ? data[i++] : 0;
        unsigned int octet_c = i < len ? data[i++] : 0;
        unsigned int triple = (octet_a << 16) | (octet_b << 8) | octet_c;

        out[j++] = BASE64_TABLE[(triple >> 18) & 0x3F];
        out[j++] = BASE64_TABLE[(triple >> 12) & 0x3F];
        out[j++] = BASE64_TABLE[(triple >> 6) & 0x3F];
        out[j++] = BASE64_TABLE[triple & 0x3F];
    }

    if (len % 3 == 1) {
        out[out_len - 1] = '=';
        out[out_len - 2] = '=';
    } else if (len % 3 == 2) {
        out[out_len - 1] = '=';
    }

    out[out_len] = '\0';
    return out;
}

void print_text_output(const char *name, const WCHAR *value) {
    if (!value) return;

    /* Convert wide string to UTF-8 (needed includes the null terminator) */
    int needed = WideCharToMultiByte(CP_UTF8, 0, value, -1, NULL, 0, NULL, NULL);
    if (needed <= 0) return;

    char *utf8 = (char *)malloc((size_t)needed);
    if (!utf8) return;

    int written = WideCharToMultiByte(CP_UTF8, 0, value, -1, utf8, needed, NULL, NULL);
    if (written <= 0) {
        free(utf8);
        return;
    }
    utf8[needed - 1] = '\0';

    size_t utf8_len = strlen(utf8);
    size_t limit = utf8_len < MAX_OUTPUT_CHARS ? utf8_len : MAX_OUTPUT_CHARS;

    if (memchr(utf8, '\n', limit) || memchr(utf8, '\r', limit)) {
        char *encoded = base64_encode((const unsigned char *)utf8, limit);
        if (encoded) {
            printf("%s_B64:%s\n", name, encoded);
            fflush(stdout);
            free(encoded);
        }
    } else {
        printf("%s:%.*s\n", name, (int)limit, utf8);
        fflush(stdout);
    }

    free(utf8);
}

static BSTR read_text_pattern_value(IUIAutomationTextPattern *tp) {
    IUIAutomationTextRange *range = NULL;
    if (FAILED(IUIAutomationTextPattern_get_DocumentRange(tp, &range)) || !range) return NULL;
    BSTR text = NULL;
    HRESULT hr = IUIAutomationTextRange_GetText(range, -1, &text);
    IUIAutomationTextRange_Release(range);
    if (FAILED(hr)) { SysFreeString(text); return NULL; }
    return text;
}

static int text_pattern_is_writable(IUIAutomationTextPattern *tp) {
    IUIAutomationTextRange *range = NULL;
    if (FAILED(IUIAutomationTextPattern_get_DocumentRange(tp, &range)) || !range) return 0;

    VARIANT read_only;
    VariantInit(&read_only);
    HRESULT hr = IUIAutomationTextRange_GetAttributeValue(
        range,
        UIA_IsReadOnlyAttributeId,
        &read_only
    );
    int writable = SUCCEEDED(hr) && read_only.vt == VT_BOOL &&
        read_only.boolVal == VARIANT_FALSE;
    VariantClear(&read_only);
    IUIAutomationTextRange_Release(range);
    return writable;
}

/* A live selection means an EDITABLE verdict would let generated text paste
 * over the user's highlighted text, so the probe must refuse it. This is the
 * authoritative check: the caller's clipboard-based capture cannot see a
 * selection whose text already matches the clipboard. */
static int text_pattern_has_selection(IUIAutomationTextPattern *tp) {
    IUIAutomationTextRangeArray *ranges = NULL;
    if (FAILED(IUIAutomationTextPattern_GetSelection(tp, &ranges)) || !ranges) return 0;

    int has_selection = 0;
    int length = 0;
    IUIAutomationTextRangeArray_get_Length(ranges, &length);
    for (int i = 0; i < length && !has_selection; i++) {
        IUIAutomationTextRange *range = NULL;
        if (FAILED(IUIAutomationTextRangeArray_GetElement(ranges, i, &range)) || !range) continue;
        BSTR text = NULL;
        if (SUCCEEDED(IUIAutomationTextRange_GetText(range, 1, &text)) && text) {
            has_selection = text[0] != L'\0';
            SysFreeString(text);
        }
        IUIAutomationTextRange_Release(range);
    }
    IUIAutomationTextRangeArray_Release(ranges);
    return has_selection;
}

/* An element without a Text pattern cannot report its selection; the verdict
 * stands because the copy-based capture works normally for those controls. */
static int focused_has_selection(IUIAutomationElement *focused) {
    IUIAutomationTextPattern *tp = NULL;
    HRESULT hr = IUIAutomationElement_GetCurrentPatternAs(
        focused, UIA_TextPatternId,
        &IID_IUIAutomationTextPattern, (void **)&tp
    );
    if (FAILED(hr) || !tp) return 0;
    int has_selection = text_pattern_has_selection(tp);
    IUIAutomationTextPattern_Release(tp);
    return has_selection;
}

/* =========================================================================
 * Strict Notepad Target Capture & Atomic Insert (STRICT_NOTEPAD_V1)
 * ========================================================================= */

#define STRICT_MAX_TEXT_LEN 1048576u
#define STRICT_MAX_STDIN_BYTES (256u * 1024u)
#define STRICT_FG_WAIT_MS 750ull
#define STRICT_FG_POLL_MS 15u
#define STRICT_MSG_TIMEOUT_MS 1500u
#define STRICT_INSERT_TIMEOUT_MS 2000u

typedef struct {
    HWND rootHwnd;
    HWND editorHwnd;
    DWORD pid;
    uint64_t processStartTime;
    char editorClass[64];
    char editorRuntimeId[256];
    char documentRuntimeId[512];
    char documentTitleUtf8[512];
    char valueSha256[65];
    uint32_t caretOffset;
    uint32_t textLength;
    int editable;
    int isPassword;
    int isReadOnly;
    int selectionCollapsed;
    WCHAR *canonBuf; /* owned when keepCanonBuf != 0 */
} StrictSnapshot;

static void strict_snapshot_free(StrictSnapshot *snap) {
    if (snap && snap->canonBuf) {
        free(snap->canonBuf);
        snap->canonBuf = NULL;
    }
}

static void strict_set_binary_stdio(void) {
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
}

/* Read all of stdin up to maxBytes + 1 (to detect overflow). */
static int strict_read_stdin(unsigned char **outBuf, size_t *outLen, size_t maxBytes) {
    *outBuf = NULL;
    *outLen = 0;
    size_t cap = 4096;
    unsigned char *buf = (unsigned char *)malloc(cap + 1);
    if (!buf) return 0;

    size_t len = 0;
    for (;;) {
        if (len >= cap) {
            if (len > maxBytes) {
                free(buf);
                return 0;
            }
            size_t nextCap = cap * 2;
            if (nextCap > maxBytes + 1) nextCap = maxBytes + 1;
            unsigned char *nb = (unsigned char *)realloc(buf, nextCap + 1);
            if (!nb) {
                free(buf);
                return 0;
            }
            buf = nb;
            cap = nextCap;
        }
        size_t toRead = cap - len;
        size_t n = fread(buf + len, 1, toRead, stdin);
        len += n;
        if (len > maxBytes) {
            free(buf);
            return 0;
        }
        if (n == 0) {
            if (ferror(stdin)) {
                free(buf);
                return 0;
            }
            break;
        }
    }
    buf[len] = '\0';
    *outBuf = buf;
    *outLen = len;
    return 1;
}

static int strict_parse_u64_exact(const char *s, size_t len, uint64_t *out) {
    if (!s || len == 0 || len > 20) return 0;
    uint64_t val = 0;
    for (size_t i = 0; i < len; i++) {
        unsigned char c = (unsigned char)s[i];
        if (c < '0' || c > '9') return 0;
        uint64_t digit = (uint64_t)(c - '0');
        if (val > (UINT64_MAX - digit) / 10ull) return 0;
        val = val * 10ull + digit;
    }
    *out = val;
    return 1;
}

static int strict_parse_u32_exact(const char *s, size_t len, uint32_t *out) {
    uint64_t v = 0;
    if (!strict_parse_u64_exact(s, len, &v) || v > UINT32_MAX) return 0;
    *out = (uint32_t)v;
    return 1;
}

static int strict_parse_header(const unsigned char *buf, size_t bufLen, size_t *pos, const char *expected) {
    size_t elen = strlen(expected);
    if (*pos + elen + 1 > bufLen) return 0;
    if (memcmp(buf + *pos, expected, elen) != 0) return 0;
    size_t p = *pos + elen;
    if (p < bufLen && buf[p] == '\r') p++;
    if (p >= bufLen || buf[p] != '\n') return 0;
    *pos = p + 1;
    return 1;
}

/* Parse "<decLen>:<payload>\n" strictly. Returns pointer into buf and payload length. */
static int strict_parse_field(
    const unsigned char *buf,
    size_t bufLen,
    size_t *pos,
    const char **outPtr,
    size_t *outLen
) {
    size_t p = *pos;
    size_t start = p;
    while (p < bufLen && buf[p] >= '0' && buf[p] <= '9') p++;
    if (p == start || p >= bufLen || buf[p] != ':') return 0;
    uint64_t flen = 0;
    if (!strict_parse_u64_exact((const char *)(buf + start), p - start, &flen)) return 0;
    p++; /* skip ':' */
    if (flen > bufLen - p) return 0;
    const char *payload = (const char *)(buf + p);
    p += (size_t)flen;
    if (p < bufLen && buf[p] == '\r') p++;
    if (p >= bufLen || buf[p] != '\n') return 0;
    p++;
    *pos = p;
    *outPtr = payload;
    *outLen = (size_t)flen;
    return 1;
}

static int strict_base64_val(unsigned char c) {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '+') return 62;
    if (c == '/') return 63;
    return -1;
}

static int strict_base64_decode(
    const char *in,
    size_t inLen,
    unsigned char **outBuf,
    size_t *outLen
) {
    *outBuf = NULL;
    *outLen = 0;
    if (inLen == 0 || (inLen % 4) != 0) return 0;

    size_t maxOut = (inLen / 4) * 3;
    unsigned char *out = (unsigned char *)malloc(maxOut + 1);
    if (!out) return 0;

    size_t j = 0;
    for (size_t i = 0; i < inLen; i += 4) {
        unsigned char c0 = (unsigned char)in[i];
        unsigned char c1 = (unsigned char)in[i + 1];
        unsigned char c2 = (unsigned char)in[i + 2];
        unsigned char c3 = (unsigned char)in[i + 3];

        int v0 = strict_base64_val(c0);
        int v1 = strict_base64_val(c1);
        if (v0 < 0 || v1 < 0) { free(out); return 0; }

        if (c2 == '=') {
            if (c3 != '=' || i + 4 != inLen) { free(out); return 0; }
            if ((v1 & 0x0F) != 0) { free(out); return 0; }
            out[j++] = (unsigned char)((v0 << 2) | (v1 >> 4));
        } else if (c3 == '=') {
            if (i + 4 != inLen) { free(out); return 0; }
            int v2 = strict_base64_val(c2);
            if (v2 < 0 || (v2 & 0x03) != 0) { free(out); return 0; }
            out[j++] = (unsigned char)((v0 << 2) | (v1 >> 4));
            out[j++] = (unsigned char)(((v1 & 0x0F) << 4) | (v2 >> 2));
        } else {
            int v2 = strict_base64_val(c2);
            int v3 = strict_base64_val(c3);
            if (v2 < 0 || v3 < 0) { free(out); return 0; }
            out[j++] = (unsigned char)((v0 << 2) | (v1 >> 4));
            out[j++] = (unsigned char)(((v1 & 0x0F) << 4) | (v2 >> 2));
            out[j++] = (unsigned char)(((v2 & 0x03) << 6) | v3);
        }
    }
    out[j] = '\0';
    *outBuf = out;
    *outLen = j;
    return 1;
}

static int strict_is_supported_editor_class(const WCHAR *cls, int *isEditOut) {
    if (!cls || cls[0] == L'\0') return 0;
    if (_wcsicmp(cls, L"Edit") == 0) {
        if (isEditOut) *isEditOut = 1;
        return 1;
    }
    if (_wcsicmp(cls, L"RichEditD2DPT") == 0 ||
        _wcsicmp(cls, L"RICHEDIT50W") == 0 ||
        _wcsicmp(cls, L"RichEdit20W") == 0) {
        if (isEditOut) *isEditOut = 0;
        return 1;
    }
    return 0;
}

static int strict_get_process_info(DWORD pid, uint64_t *startTimeOut, int *isNotepadOut) {
    if (isNotepadOut) *isNotepadOut = 0;
    if (startTimeOut) *startTimeOut = 0;
    if (pid == 0) return 0;

    HANDLE hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!hProc) return 0;

    WCHAR imagePath[MAX_PATH * 4];
    DWORD pathLen = (DWORD)(sizeof(imagePath) / sizeof(imagePath[0]));
    int ok = 0;
    if (QueryFullProcessImageNameW(hProc, 0, imagePath, &pathLen) && pathLen > 0) {
        const WCHAR *base = imagePath;
        for (DWORD i = 0; i < pathLen; i++) {
            if (imagePath[i] == L'\\' || imagePath[i] == L'/') {
                base = imagePath + i + 1;
            }
        }
        int isNotepad = (_wcsicmp(base, L"notepad.exe") == 0);
        if (isNotepadOut) *isNotepadOut = isNotepad;

        FILETIME ftCreate, ftExit, ftKernel, ftUser;
        if (GetProcessTimes(hProc, &ftCreate, &ftExit, &ftKernel, &ftUser)) {
            uint64_t st = ((uint64_t)ftCreate.dwHighDateTime << 32) | (uint64_t)ftCreate.dwLowDateTime;
            if (startTimeOut) *startTimeOut = st;
            ok = 1;
        }
    }
    CloseHandle(hProc);
    return ok;
}

static int strict_format_runtime_id(IUIAutomationElement *elem, char *outBuf, size_t outCap) {
    if (!elem || !outBuf || outCap < 4) return 0;
    outBuf[0] = '\0';

    SAFEARRAY *sa = NULL;
    HRESULT hr = IUIAutomationElement_GetRuntimeId(elem, &sa);
    if (FAILED(hr) || !sa) return 0;

    LONG lbound = 0, ubound = -1;
    if (FAILED(SafeArrayGetLBound(sa, 1, &lbound)) ||
        FAILED(SafeArrayGetUBound(sa, 1, &ubound)) ||
        ubound < lbound) {
        SafeArrayDestroy(sa);
        return 0;
    }

    int *data = NULL;
    if (FAILED(SafeArrayAccessData(sa, (void **)&data)) || !data) {
        SafeArrayDestroy(sa);
        return 0;
    }

    size_t pos = 0;
    LONG count = ubound - lbound + 1;
    int ok = 1;
    for (LONG i = 0; i < count; i++) {
        int n = snprintf(outBuf + pos, outCap - pos, i == 0 ? "%d" : "-%d", data[i]);
        if (n < 0 || (size_t)n >= outCap - pos) {
            ok = 0;
            break;
        }
        pos += (size_t)n;
    }

    SafeArrayUnaccessData(sa);
    SafeArrayDestroy(sa);
    return ok && pos > 0;
}

typedef struct {
    int count;
} StrictEditorCountCtx;

static BOOL CALLBACK strict_count_editor_children_cb(HWND hwnd, LPARAM lParam) {
    StrictEditorCountCtx *ctx = (StrictEditorCountCtx *)lParam;
    WCHAR cls[128];
    if (GetClassNameW(hwnd, cls, (int)(sizeof(cls) / sizeof(cls[0]))) > 0) {
        if (strict_is_supported_editor_class(cls, NULL)) {
            ctx->count++;
        }
    }
    return TRUE;
}

static int strict_resolve_document_runtime_id(
    IUIAutomation *automation,
    HWND rootHwnd,
    HWND editorHwnd,
    const char *editorRuntimeId,
    char *outBuf,
    size_t outCap
) {
    outBuf[0] = '\0';
    IUIAutomationElement *rootElem = NULL;
    HRESULT hr = IUIAutomation_ElementFromHandle(automation, (UIA_HWND)rootHwnd, &rootElem);
    if (FAILED(hr) || !rootElem) return 0;

    VARIANT varTab;
    VariantInit(&varTab);
    varTab.vt = VT_I4;
    varTab.lVal = UIA_TabItemControlTypeId;

    IUIAutomationCondition *tabCond = NULL;
    hr = IUIAutomation_CreatePropertyCondition(automation, UIA_ControlTypePropertyId, varTab, &tabCond);
    VariantClear(&varTab);
    if (FAILED(hr) || !tabCond) {
        IUIAutomationElement_Release(rootElem);
        return 0;
    }

    IUIAutomationElementArray *tabs = NULL;
    hr = IUIAutomationElement_FindAll(rootElem, TreeScope_Descendants, tabCond, &tabs);
    IUIAutomationCondition_Release(tabCond);
    IUIAutomationElement_Release(rootElem);
    if (FAILED(hr) || !tabs) return 0;

    int tabCount = 0;
    if (FAILED(IUIAutomationElementArray_get_Length(tabs, &tabCount))) {
        IUIAutomationElementArray_Release(tabs);
        return 0;
    }

    if (tabCount > 0) {
        int selectedCount = 0;
        char selectedRid[256];
        selectedRid[0] = '\0';

        for (int i = 0; i < tabCount; i++) {
            IUIAutomationElement *tab = NULL;
            if (FAILED(IUIAutomationElementArray_GetElement(tabs, i, &tab)) || !tab) continue;

            IUIAutomationSelectionItemPattern *selPat = NULL;
            HRESULT phr = IUIAutomationElement_GetCurrentPatternAs(
                tab,
                UIA_SelectionItemPatternId,
                &IID_IUIAutomationSelectionItemPattern,
                (void **)&selPat
            );
            if (SUCCEEDED(phr) && selPat) {
                BOOL isSel = FALSE;
                if (SUCCEEDED(IUIAutomationSelectionItemPattern_get_CurrentIsSelected(selPat, &isSel)) && isSel) {
                    selectedCount++;
                    if (selectedCount == 1) {
                        if (!strict_format_runtime_id(tab, selectedRid, sizeof(selectedRid))) {
                            selectedRid[0] = '\0';
                        }
                    }
                }
                IUIAutomationSelectionItemPattern_Release(selPat);
            }
            IUIAutomationElement_Release(tab);
        }
        IUIAutomationElementArray_Release(tabs);

        if (selectedCount != 1 || selectedRid[0] == '\0') return 0;
        int n = snprintf(outBuf, outCap, "tab:%s", selectedRid);
        return (n > 0 && (size_t)n < outCap);
    }

    IUIAutomationElementArray_Release(tabs);

    /* count == 0: classic single-doc Edit or single-editor window with exactly 1 Edit/RichEdit descendant */
    StrictEditorCountCtx ctx;
    ctx.count = 0;
    EnumChildWindows(rootHwnd, strict_count_editor_children_cb, (LPARAM)&ctx);
    if (ctx.count != 1) return 0;

    int n = snprintf(
        outBuf,
        outCap,
        "doc:%" PRIu64 ":%" PRIu64 ":%s",
        (uint64_t)(uintptr_t)rootHwnd,
        (uint64_t)(uintptr_t)editorHwnd,
        editorRuntimeId
    );
    return (n > 0 && (size_t)n < outCap);
}

static int strict_read_window_text_raw(HWND editorHwnd, WCHAR **outBuf, uint32_t *outLen) {
    *outBuf = NULL;
    *outLen = 0;

    DWORD_PTR lenRes = 0;
    if (!SendMessageTimeoutW(
            editorHwnd,
            WM_GETTEXTLENGTH,
            0,
            0,
            SMTO_ABORTIFHUNG | SMTO_BLOCK,
            STRICT_MSG_TIMEOUT_MS,
            &lenRes
        )) {
        return 0;
    }

    if (lenRes > (DWORD_PTR)STRICT_MAX_TEXT_LEN) return 0;
    uint32_t rawCap = (uint32_t)lenRes;

    WCHAR *buf = (WCHAR *)malloc(((size_t)rawCap + 2) * sizeof(WCHAR));
    if (!buf) return 0;
    buf[0] = L'\0';

    DWORD_PTR copied = 0;
    if (!SendMessageTimeoutW(
            editorHwnd,
            WM_GETTEXT,
            (WPARAM)(rawCap + 1),
            (LPARAM)buf,
            SMTO_ABORTIFHUNG | SMTO_BLOCK,
            STRICT_MSG_TIMEOUT_MS,
            &copied
        )) {
        free(buf);
        return 0;
    }

    if (copied > (DWORD_PTR)rawCap) {
        /* Text grew between WM_GETTEXTLENGTH and WM_GETTEXT */
        free(buf);
        return 0;
    }
    buf[copied] = L'\0';
    *outBuf = buf;
    *outLen = (uint32_t)copied;
    return 1;
}

/* Canonicalize \r\n -> \n and lone \r -> \n. Also maps rawSelPos (if <= rawLen) to canonSelPos. */
static int strict_canonicalize_utf16(
    const WCHAR *raw,
    uint32_t rawLen,
    uint32_t rawSelPos,
    WCHAR **outCanon,
    uint32_t *outCanonLen,
    uint32_t *outCanonSelPos
) {
    *outCanon = NULL;
    *outCanonLen = 0;
    if (outCanonSelPos) *outCanonSelPos = 0;

    WCHAR *canon = (WCHAR *)malloc(((size_t)rawLen + 1) * sizeof(WCHAR));
    if (!canon) return 0;

    uint32_t j = 0;
    uint32_t mappedSel = 0;
    int selMapped = 0;

    for (uint32_t i = 0; i < rawLen; i++) {
        if (i == rawSelPos) {
            mappedSel = j;
            selMapped = 1;
        }
        WCHAR ch = raw[i];
        if (ch == L'\r') {
            if (i + 1 < rawLen && raw[i + 1] == L'\n') {
                i++; /* skip \n of \r\n */
            }
            canon[j++] = L'\n';
        } else {
            canon[j++] = ch;
        }
    }
    if (!selMapped && rawSelPos == rawLen) {
        mappedSel = j;
        selMapped = 1;
    }
    canon[j] = L'\0';

    *outCanon = canon;
    *outCanonLen = j;
    if (outCanonSelPos) *outCanonSelPos = selMapped ? mappedSel : j;
    return 1;
}

/* Double-check UIA TextPattern.GetSelection() does not report a non-degenerate range. */
static int strict_uia_selection_is_nondegenerate(IUIAutomationElement *focused) {
    IUIAutomationTextPattern *tp = NULL;
    HRESULT hr = IUIAutomationElement_GetCurrentPatternAs(
        focused,
        UIA_TextPatternId,
        &IID_IUIAutomationTextPattern,
        (void **)&tp
    );
    if (FAILED(hr) || !tp) return 0;

    IUIAutomationTextRangeArray *ranges = NULL;
    int nonDegenerate = 0;
    if (SUCCEEDED(IUIAutomationTextPattern_GetSelection(tp, &ranges)) && ranges) {
        int len = 0;
        if (SUCCEEDED(IUIAutomationTextRangeArray_get_Length(ranges, &len))) {
            for (int i = 0; i < len && !nonDegenerate; i++) {
                IUIAutomationTextRange *range = NULL;
                if (SUCCEEDED(IUIAutomationTextRangeArray_GetElement(ranges, i, &range)) && range) {
                    int cmp = 0;
                    HRESULT chr = IUIAutomationTextRange_CompareEndpoints(
                        range,
                        TextPatternRangeEndpoint_Start,
                        range,
                        TextPatternRangeEndpoint_End,
                        &cmp
                    );
                    if (SUCCEEDED(chr) && cmp != 0) {
                        nonDegenerate = 1;
                    }
                    IUIAutomationTextRange_Release(range);
                }
            }
        }
        IUIAutomationTextRangeArray_Release(ranges);
    }
    IUIAutomationTextPattern_Release(tp);
    return nonDegenerate;
}

static int strict_sha256_utf16le(const WCHAR *buf, uint32_t len, char outHex[65]) {
    BCRYPT_ALG_HANDLE hAlg = NULL;
    BCRYPT_HASH_HANDLE hHash = NULL;
    DWORD hashObjLen = 0, cbData = 0, hashLen = 0;
    PUCHAR hashObj = NULL;
    UCHAR hash[32];
    int ok = 0;

    if (BCryptOpenAlgorithmProvider(&hAlg, BCRYPT_SHA256_ALGORITHM, NULL, 0) != 0) {
        goto cleanup;
    }
    if (BCryptGetProperty(hAlg, BCRYPT_OBJECT_LENGTH, (PUCHAR)&hashObjLen, sizeof(DWORD), &cbData, 0) != 0) {
        goto cleanup;
    }
    if (BCryptGetProperty(hAlg, BCRYPT_HASH_LENGTH, (PUCHAR)&hashLen, sizeof(DWORD), &cbData, 0) != 0 || hashLen != 32) {
        goto cleanup;
    }
    hashObj = (PUCHAR)malloc(hashObjLen);
    if (!hashObj) goto cleanup;

    if (BCryptCreateHash(hAlg, &hHash, hashObj, hashObjLen, NULL, 0, 0) != 0) {
        goto cleanup;
    }
    if (len > 0) {
        ULONG byteLen = (ULONG)((size_t)len * sizeof(WCHAR));
        if (BCryptHashData(hHash, (PUCHAR)buf, byteLen, 0) != 0) {
            goto cleanup;
        }
    }
    if (BCryptFinishHash(hHash, hash, 32, 0) != 0) {
        goto cleanup;
    }

    static const char HEX[] = "0123456789abcdef";
    for (int i = 0; i < 32; i++) {
        outHex[i * 2] = HEX[(hash[i] >> 4) & 0x0F];
        outHex[i * 2 + 1] = HEX[hash[i] & 0x0F];
    }
    outHex[64] = '\0';
    ok = 1;

cleanup:
    if (hHash) BCryptDestroyHash(hHash);
    if (hashObj) free(hashObj);
    if (hAlg) BCryptCloseAlgorithmProvider(hAlg, 0);
    return ok;
}

static void strict_read_sanitized_title(HWND rootHwnd, char *outUtf8, size_t outCap) {
    WCHAR titleBuf[256];
    int len = GetWindowTextW(rootHwnd, titleBuf, 256);
    if (len < 0) len = 0;
    if (len > 255) len = 255;
    titleBuf[len] = L'\0';

    static const WCHAR SUFFIX[] = L" - Notepad";
    const int suffixLen = 10;
    if (len >= suffixLen && _wcsicmp(titleBuf + (len - suffixLen), SUFFIX) == 0) {
        len -= suffixLen;
        titleBuf[len] = L'\0';
    }

    /* Trim leading/trailing ASCII whitespace */
    int start = 0;
    while (start < len && (titleBuf[start] == L' ' || titleBuf[start] == L'\t')) start++;
    while (len > start && (titleBuf[len - 1] == L' ' || titleBuf[len - 1] == L'\t')) len--;
    if (start > 0) {
        memmove(titleBuf, titleBuf + start, (size_t)(len - start) * sizeof(WCHAR));
        len -= start;
        titleBuf[len] = L'\0';
    }

    if (len > 120) {
        len = 120;
        titleBuf[len] = L'\0';
    }

    if (len == 0) {
        snprintf(outUtf8, outCap, "Untitled");
        return;
    }

    int n = WideCharToMultiByte(CP_UTF8, 0, titleBuf, len, outUtf8, (int)outCap - 1, NULL, NULL);
    if (n <= 0) {
        snprintf(outUtf8, outCap, "Untitled");
        return;
    }
    outUtf8[n] = '\0';
}

static void strict_print_json_string(const char *s) {
    putchar('"');
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        unsigned char c = *p;
        if (c == '"') fputs("\\\"", stdout);
        else if (c == '\\') fputs("\\\\", stdout);
        else if (c == '\b') fputs("\\b", stdout);
        else if (c == '\f') fputs("\\f", stdout);
        else if (c == '\n') fputs("\\n", stdout);
        else if (c == '\r') fputs("\\r", stdout);
        else if (c == '\t') fputs("\\t", stdout);
        else if (c < 0x20) printf("\\u%04x", (unsigned int)c);
        else putchar((int)c);
    }
    putchar('"');
}

/* Return codes for foreground-release wait */
#define STRICT_FG_OK 0
#define STRICT_FG_WRONG_FOREGROUND 1
#define STRICT_FG_UNAVAILABLE 2

static int strict_wait_for_foreground(DWORD ownerPid, HWND expectedHwnd) {
    ULONGLONG start = GetTickCount64();
    for (;;) {
        if (!IsWindow(expectedHwnd)) {
            return STRICT_FG_UNAVAILABLE;
        }
        HWND fg = GetForegroundWindow();
        HWND fgRoot = fg ? GetAncestor(fg, GA_ROOT) : NULL;
        if (fgRoot != NULL && fgRoot == expectedHwnd) {
            return STRICT_FG_OK;
        }

        if (fg != NULL) {
            DWORD fgPid = 0;
            GetWindowThreadProcessId(fg, &fgPid);
            if (fgPid != ownerPid) {
                return STRICT_FG_WRONG_FOREGROUND;
            }
        }

        ULONGLONG elapsed = GetTickCount64() - start;
        if (elapsed >= STRICT_FG_WAIT_MS) {
            return STRICT_FG_UNAVAILABLE;
        }
        Sleep(STRICT_FG_POLL_MS);
    }
}

/* Capture strict Notepad snapshot of the current foreground window.
 * Returns 1 on valid snapshot, 0 on any failure / non-Notepad / unsupported state. */
static int strict_capture_snapshot(IUIAutomation *automation, StrictSnapshot *snap, int keepCanonBuf) {
    memset(snap, 0, sizeof(*snap));

    HWND fg = GetForegroundWindow();
    if (!fg) return 0;
    HWND rootHwnd = GetAncestor(fg, GA_ROOT);
    if (!rootHwnd || !IsWindow(rootHwnd)) return 0;

    DWORD rootPid = 0;
    DWORD rootTid = GetWindowThreadProcessId(rootHwnd, &rootPid);
    if (rootPid == 0) return 0;

    int isNotepad = 0;
    uint64_t procStart = 0;
    if (!strict_get_process_info(rootPid, &procStart, &isNotepad) || !isNotepad) {
        return 0;
    }

    IUIAutomationElement *focused = NULL;
    HRESULT hr = IUIAutomation_GetFocusedElement(automation, &focused);
    if (FAILED(hr) || !focused) return 0;

    int focusedPid = 0;
    BOOL isEnabled = FALSE;
    BOOL isPassword = TRUE;
    if (FAILED(IUIAutomationElement_get_CurrentProcessId(focused, &focusedPid)) ||
        focusedPid != (int)rootPid ||
        FAILED(IUIAutomationElement_get_CurrentIsEnabled(focused, &isEnabled)) ||
        !isEnabled ||
        FAILED(IUIAutomationElement_get_CurrentIsPassword(focused, &isPassword)) ||
        isPassword) {
        IUIAutomationElement_Release(focused);
        return 0;
    }

    UIA_HWND uiaHwnd = NULL;
    IUIAutomationElement_get_CurrentNativeWindowHandle(focused, &uiaHwnd);
    HWND editorHwnd = (HWND)uiaHwnd;
    if (!editorHwnd && rootTid != 0) {
        GUITHREADINFO gui;
        memset(&gui, 0, sizeof(gui));
        gui.cbSize = sizeof(gui);
        if (GetGUIThreadInfo(rootTid, &gui) && gui.hwndFocus) {
            editorHwnd = gui.hwndFocus;
        }
    }

    if (!editorHwnd ||
        !IsWindow(editorHwnd) ||
        GetAncestor(editorHwnd, GA_ROOT) != rootHwnd ||
        !IsWindowEnabled(editorHwnd)) {
        IUIAutomationElement_Release(focused);
        return 0;
    }

    WCHAR clsW[64];
    int clsLen = GetClassNameW(editorHwnd, clsW, (int)(sizeof(clsW) / sizeof(clsW[0])));
    int isClassicEdit = 0;
    if (clsLen <= 0 || !strict_is_supported_editor_class(clsW, &isClassicEdit)) {
        IUIAutomationElement_Release(focused);
        return 0;
    }

    LONG_PTR style = GetWindowLongPtrW(editorHwnd, GWL_STYLE);
    if ((style & ES_READONLY) != 0 || (style & ES_PASSWORD) != 0) {
        IUIAutomationElement_Release(focused);
        return 0;
    }

    /* Check UIA ValuePattern.CurrentIsReadOnly if supported */
    IUIAutomationValuePattern *valPat = NULL;
    if (SUCCEEDED(IUIAutomationElement_GetCurrentPatternAs(
            focused,
            UIA_ValuePatternId,
            &IID_IUIAutomationValuePattern,
            (void **)&valPat
        )) && valPat) {
        BOOL uiaReadOnly = FALSE;
        HRESULT roHr = IUIAutomationValuePattern_get_CurrentIsReadOnly(valPat, &uiaReadOnly);
        IUIAutomationValuePattern_Release(valPat);
        if (SUCCEEDED(roHr) && uiaReadOnly) {
            IUIAutomationElement_Release(focused);
            return 0;
        }
    }

    /* Check UIA TextPattern IsReadOnly attribute if supported */
    IUIAutomationTextPattern *txtPat = NULL;
    if (SUCCEEDED(IUIAutomationElement_GetCurrentPatternAs(
            focused,
            UIA_TextPatternId,
            &IID_IUIAutomationTextPattern,
            (void **)&txtPat
        )) && txtPat) {
        IUIAutomationTextRange *docRange = NULL;
        if (SUCCEEDED(IUIAutomationTextPattern_get_DocumentRange(txtPat, &docRange)) && docRange) {
            VARIANT vRo;
            VariantInit(&vRo);
            if (SUCCEEDED(IUIAutomationTextRange_GetAttributeValue(docRange, UIA_IsReadOnlyAttributeId, &vRo)) &&
                vRo.vt == VT_BOOL && vRo.boolVal != VARIANT_FALSE) {
                VariantClear(&vRo);
                IUIAutomationTextRange_Release(docRange);
                IUIAutomationTextPattern_Release(txtPat);
                IUIAutomationElement_Release(focused);
                return 0;
            }
            VariantClear(&vRo);
            IUIAutomationTextRange_Release(docRange);
        }
        IUIAutomationTextPattern_Release(txtPat);
    }

    char editorRid[256];
    if (!strict_format_runtime_id(focused, editorRid, sizeof(editorRid))) {
        IUIAutomationElement_Release(focused);
        return 0;
    }

    char docRid[512];
    if (!strict_resolve_document_runtime_id(automation, rootHwnd, editorHwnd, editorRid, docRid, sizeof(docRid))) {
        IUIAutomationElement_Release(focused);
        return 0;
    }

    /* Read editor text */
    WCHAR *rawBuf = NULL;
    uint32_t rawLen = 0;
    if (!strict_read_window_text_raw(editorHwnd, &rawBuf, &rawLen)) {
        IUIAutomationElement_Release(focused);
        return 0;
    }

    WCHAR *canonBuf = NULL;
    uint32_t canonLen = 0;
    uint32_t caretOffset = 0;
    int selOk = 0;

    if (isClassicEdit) {
        DWORD selStart = 0, selEnd = 0;
        DWORD_PTR selRes = 0;
        if (SendMessageTimeoutW(
                editorHwnd,
                EM_GETSEL,
                (WPARAM)&selStart,
                (LPARAM)&selEnd,
                SMTO_ABORTIFHUNG | SMTO_BLOCK,
                STRICT_MSG_TIMEOUT_MS,
                &selRes
            )) {
            if (selStart == selEnd &&
                selStart <= rawLen &&
                !(selStart > 0 && rawBuf[selStart - 1] == L'\r' && rawBuf[selStart] == L'\n')) {
                if (strict_canonicalize_utf16(rawBuf, rawLen, selStart, &canonBuf, &canonLen, &caretOffset)) {
                    selOk = 1;
                }
            }
        }
    } else {
        /* RichEditD2DPT / RICHEDIT50W / RichEdit20W:
         * Use EM_GETSEL (0x00B0, < WM_USER) rather than EM_EXGETSEL (WM_USER+52)
         * because Windows user32 automatically marshals EM_GETSEL LPDWORD pointers
         * across process boundaries (full 32-bit offsets, including >65535) whereas
         * >= WM_USER pointer messages are NOT marshaled and would AV Notepad.
         * RichEdit reports EM_GETSEL in internal 1-char-per-newline offsets matching canonBuf. */
        DWORD selStart = 0, selEnd = 0;
        DWORD_PTR selRes = 0;
        if (SendMessageTimeoutW(
                editorHwnd,
                EM_GETSEL,
                (WPARAM)&selStart,
                (LPARAM)&selEnd,
                SMTO_ABORTIFHUNG | SMTO_BLOCK,
                STRICT_MSG_TIMEOUT_MS,
                &selRes
            )) {
            if (strict_canonicalize_utf16(rawBuf, rawLen, 0, &canonBuf, &canonLen, NULL)) {
                if (selStart == selEnd && selStart <= canonLen) {
                    if (!strict_uia_selection_is_nondegenerate(focused)) {
                        caretOffset = selStart;
                        selOk = 1;
                    }
                }
            }
        }
    }

    free(rawBuf);
    IUIAutomationElement_Release(focused);

    if (!selOk || !canonBuf || canonLen > STRICT_MAX_TEXT_LEN) {
        free(canonBuf);
        return 0;
    }

    char shaHex[65];
    if (!strict_sha256_utf16le(canonBuf, canonLen, shaHex)) {
        free(canonBuf);
        return 0;
    }

    int clsUtf8Len = WideCharToMultiByte(CP_UTF8, 0, clsW, clsLen, snap->editorClass, (int)sizeof(snap->editorClass) - 1, NULL, NULL);
    if (clsUtf8Len <= 0) {
        free(canonBuf);
        return 0;
    }
    snap->editorClass[clsUtf8Len] = '\0';

    snap->rootHwnd = rootHwnd;
    snap->editorHwnd = editorHwnd;
    snap->pid = rootPid;
    snap->processStartTime = procStart;
    snprintf(snap->editorRuntimeId, sizeof(snap->editorRuntimeId), "%s", editorRid);
    snprintf(snap->documentRuntimeId, sizeof(snap->documentRuntimeId), "%s", docRid);
    snprintf(snap->valueSha256, sizeof(snap->valueSha256), "%s", shaHex);
    strict_read_sanitized_title(rootHwnd, snap->documentTitleUtf8, sizeof(snap->documentTitleUtf8));
    snap->caretOffset = caretOffset;
    snap->textLength = canonLen;
    snap->editable = 1;
    snap->isPassword = 0;
    snap->isReadOnly = 0;
    snap->selectionCollapsed = 1;
    if (keepCanonBuf) {
        snap->canonBuf = canonBuf;
    } else {
        free(canonBuf);
        snap->canonBuf = NULL;
    }
    return 1;
}

static void strict_print_snapshot_json(const StrictSnapshot *s) {
    printf(
        "{\"schema\":\"STRICT_NOTEPAD_V1\",\"exeBasename\":\"notepad.exe\","
        "\"hwnd\":\"%" PRIu64 "\",\"editorHwnd\":\"%" PRIu64 "\",\"editorClass\":",
        (uint64_t)(uintptr_t)s->rootHwnd,
        (uint64_t)(uintptr_t)s->editorHwnd
    );
    strict_print_json_string(s->editorClass);
    printf(
        ",\"pid\":%lu,\"processStartTime\":\"%" PRIu64 "\",\"editorRuntimeId\":",
        (unsigned long)s->pid,
        s->processStartTime
    );
    strict_print_json_string(s->editorRuntimeId);
    fputs(",\"documentRuntimeId\":", stdout);
    strict_print_json_string(s->documentRuntimeId);
    printf(
        ",\"editable\":%s,\"isPassword\":%s,\"isReadOnly\":%s,\"selectionCollapsed\":%s,"
        "\"caretOffset\":%u,\"textLength\":%u,\"valueSha256\":\"%s\",\"documentTitle\":",
        s->editable ? "true" : "false",
        s->isPassword ? "true" : "false",
        s->isReadOnly ? "true" : "false",
        s->selectionCollapsed ? "true" : "false",
        s->caretOffset,
        s->textLength,
        s->valueSha256
    );
    strict_print_json_string(s->documentTitleUtf8);
    fputs("}\n", stdout);
    fflush(stdout);
}

static void strict_print_insert_result(const char *status, const char *evidenceCode, int dispatched) {
    printf(
        "{\"schema\":\"STRICT_NOTEPAD_V1\",\"status\":\"%s\",\"evidenceCode\":\"%s\",\"dispatched\":%s}\n",
        status,
        evidenceCode,
        dispatched ? "true" : "false"
    );
    fflush(stdout);
}

static int strict_mode_capabilities(void) {
    strict_set_binary_stdio();
    fputs("STRICT_NOTEPAD_V1\n", stdout);
    fflush(stdout);
    return 0;
}

static int strict_mode_capture(void) {
    strict_set_binary_stdio();

    unsigned char *stdinBuf = NULL;
    size_t stdinLen = 0;
    if (!strict_read_stdin(&stdinBuf, &stdinLen, STRICT_MAX_STDIN_BYTES)) {
        fputs("null\n", stdout);
        fflush(stdout);
        return 0;
    }

    if (stdinLen > 0) {
        size_t pos = 0;
        const char *ownerPidStr = NULL, *expectedHwndStr = NULL;
        size_t ownerPidLen = 0, expectedHwndLen = 0;
        uint32_t ownerPid = 0;
        uint64_t expectedHwndVal = 0;

        int parsed =
            strict_parse_header(stdinBuf, stdinLen, &pos, "WAIT_FG_V1") &&
            strict_parse_field(stdinBuf, stdinLen, &pos, &ownerPidStr, &ownerPidLen) &&
            strict_parse_field(stdinBuf, stdinLen, &pos, &expectedHwndStr, &expectedHwndLen) &&
            pos == stdinLen &&
            strict_parse_u32_exact(ownerPidStr, ownerPidLen, &ownerPid) &&
            strict_parse_u64_exact(expectedHwndStr, expectedHwndLen, &expectedHwndVal) &&
            expectedHwndVal != 0;
        free(stdinBuf);
        if (!parsed) {
            fputs("null\n", stdout);
            fflush(stdout);
            return 0;
        }

        int fgStatus = strict_wait_for_foreground((DWORD)ownerPid, (HWND)(uintptr_t)expectedHwndVal);
        if (fgStatus == STRICT_FG_WRONG_FOREGROUND) {
            fputs("{\"schema\":\"STRICT_NOTEPAD_V1\",\"veto\":\"wrong_foreground\"}\n", stdout);
            fflush(stdout);
            return 0;
        }
        if (fgStatus != STRICT_FG_OK) {
            fputs("null\n", stdout);
            fflush(stdout);
            return 0;
        }
    } else {
        free(stdinBuf);
    }

    HRESULT hr = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);
    if (FAILED(hr)) {
        fputs("null\n", stdout);
        fflush(stdout);
        return 0;
    }

    IUIAutomation *automation = NULL;
    hr = CoCreateInstance(
        &CLSID_CUIAutomation, NULL, CLSCTX_INPROC_SERVER,
        &IID_IUIAutomation, (void **)&automation
    );
    if (FAILED(hr) || !automation) {
        CoUninitialize();
        fputs("null\n", stdout);
        fflush(stdout);
        return 0;
    }

    StrictSnapshot snap;
    if (strict_capture_snapshot(automation, &snap, 0)) {
        strict_print_snapshot_json(&snap);
        strict_snapshot_free(&snap);
    } else {
        fputs("null\n", stdout);
        fflush(stdout);
    }

    IUIAutomation_Release(automation);
    CoUninitialize();
    return 0;
}

/* Convert canonical/raw UTF-16 text to CRLF line endings (\r\n, \n, \r -> \r\n). */
static WCHAR *strict_to_crlf_utf16(const WCHAR *in, uint32_t inLen, uint32_t *outLen) {
    /* Worst case: every char is \n or \r -> 2x length */
    size_t maxOut = (size_t)inLen * 2 + 1;
    WCHAR *out = (WCHAR *)malloc(maxOut * sizeof(WCHAR));
    if (!out) return NULL;

    uint32_t j = 0;
    for (uint32_t i = 0; i < inLen; i++) {
        WCHAR ch = in[i];
        if (ch == L'\r') {
            if (i + 1 < inLen && in[i + 1] == L'\n') i++;
            out[j++] = L'\r';
            out[j++] = L'\n';
        } else if (ch == L'\n') {
            out[j++] = L'\r';
            out[j++] = L'\n';
        } else {
            out[j++] = ch;
        }
    }
    out[j] = L'\0';
    if (outLen) *outLen = j;
    return out;
}

static int strict_mode_insert(void) {
    strict_set_binary_stdio();

    unsigned char *stdinBuf = NULL;
    size_t stdinLen = 0;
    if (!strict_read_stdin(&stdinBuf, &stdinLen, STRICT_MAX_STDIN_BYTES) || stdinLen == 0) {
        free(stdinBuf);
        strict_print_insert_result("failed", "target_unavailable", 0);
        return 0;
    }

    size_t pos = 0;
    const char *fOwnerPid = NULL, *fHwnd = NULL, *fEditorHwnd = NULL, *fPid = NULL;
    const char *fProcStart = NULL, *fEditorClass = NULL, *fEditorRid = NULL, *fDocRid = NULL;
    const char *fCaret = NULL, *fTextLen = NULL, *fSha256 = NULL, *fTextB64 = NULL;
    size_t lOwnerPid = 0, lHwnd = 0, lEditorHwnd = 0, lPid = 0;
    size_t lProcStart = 0, lEditorClass = 0, lEditorRid = 0, lDocRid = 0;
    size_t lCaret = 0, lTextLen = 0, lSha256 = 0, lTextB64 = 0;

    int parsed =
        strict_parse_header(stdinBuf, stdinLen, &pos, "STRICT_NOTEPAD_INSERT_V1") &&
        strict_parse_field(stdinBuf, stdinLen, &pos, &fOwnerPid, &lOwnerPid) &&
        strict_parse_field(stdinBuf, stdinLen, &pos, &fHwnd, &lHwnd) &&
        strict_parse_field(stdinBuf, stdinLen, &pos, &fEditorHwnd, &lEditorHwnd) &&
        strict_parse_field(stdinBuf, stdinLen, &pos, &fPid, &lPid) &&
        strict_parse_field(stdinBuf, stdinLen, &pos, &fProcStart, &lProcStart) &&
        strict_parse_field(stdinBuf, stdinLen, &pos, &fEditorClass, &lEditorClass) &&
        strict_parse_field(stdinBuf, stdinLen, &pos, &fEditorRid, &lEditorRid) &&
        strict_parse_field(stdinBuf, stdinLen, &pos, &fDocRid, &lDocRid) &&
        strict_parse_field(stdinBuf, stdinLen, &pos, &fCaret, &lCaret) &&
        strict_parse_field(stdinBuf, stdinLen, &pos, &fTextLen, &lTextLen) &&
        strict_parse_field(stdinBuf, stdinLen, &pos, &fSha256, &lSha256) &&
        strict_parse_field(stdinBuf, stdinLen, &pos, &fTextB64, &lTextB64) &&
        pos == stdinLen;

    uint32_t ownerPid = 0, expPid = 0, expCaret = 0, expTextLen = 0;
    uint64_t expHwndVal = 0, expEditorHwndVal = 0, expProcStart = 0;

    if (!parsed ||
        !strict_parse_u32_exact(fOwnerPid, lOwnerPid, &ownerPid) ||
        !strict_parse_u64_exact(fHwnd, lHwnd, &expHwndVal) || expHwndVal == 0 ||
        !strict_parse_u64_exact(fEditorHwnd, lEditorHwnd, &expEditorHwndVal) || expEditorHwndVal == 0 ||
        !strict_parse_u32_exact(fPid, lPid, &expPid) || expPid == 0 ||
        !strict_parse_u64_exact(fProcStart, lProcStart, &expProcStart) ||
        lEditorClass == 0 || lEditorClass >= 64 ||
        lEditorRid == 0 || lEditorRid >= 256 ||
        lDocRid == 0 || lDocRid >= 512 ||
        !strict_parse_u32_exact(fCaret, lCaret, &expCaret) ||
        !strict_parse_u32_exact(fTextLen, lTextLen, &expTextLen) ||
        expTextLen > STRICT_MAX_TEXT_LEN ||
        expCaret > expTextLen ||
        lSha256 != 64 ||
        lTextB64 == 0) {
        free(stdinBuf);
        strict_print_insert_result("failed", "target_unavailable", 0);
        return 0;
    }

    /* Validate sha256 hex chars */
    for (size_t i = 0; i < 64; i++) {
        char c = fSha256[i];
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) {
            free(stdinBuf);
            strict_print_insert_result("failed", "target_unavailable", 0);
            return 0;
        }
    }

    /* Decode base64 UTF-8 payload */
    unsigned char *utf8Text = NULL;
    size_t utf8Len = 0;
    if (!strict_base64_decode(fTextB64, lTextB64, &utf8Text, &utf8Len) || utf8Len == 0) {
        free(utf8Text);
        free(stdinBuf);
        strict_print_insert_result("failed", "target_unavailable", 0);
        return 0;
    }
    /* Reject embedded NUL bytes */
    if (memchr(utf8Text, '\0', utf8Len) != NULL) {
        free(utf8Text);
        free(stdinBuf);
        strict_print_insert_result("failed", "target_unavailable", 0);
        return 0;
    }

    /* Strictly decode UTF-8 -> UTF-16 */
    int wLen = MultiByteToWideChar(
        CP_UTF8,
        MB_ERR_INVALID_CHARS,
        (LPCCH)utf8Text,
        (int)utf8Len,
        NULL,
        0
    );
    if (wLen <= 0) {
        free(utf8Text);
        free(stdinBuf);
        strict_print_insert_result("failed", "target_unavailable", 0);
        return 0;
    }
    WCHAR *insertedRawW = (WCHAR *)malloc(((size_t)wLen + 1) * sizeof(WCHAR));
    if (!insertedRawW) {
        free(utf8Text);
        free(stdinBuf);
        strict_print_insert_result("failed", "target_unavailable", 0);
        return 0;
    }
    int wWritten = MultiByteToWideChar(
        CP_UTF8,
        MB_ERR_INVALID_CHARS,
        (LPCCH)utf8Text,
        (int)utf8Len,
        insertedRawW,
        wLen
    );
    free(utf8Text);
    if (wWritten != wLen) {
        free(insertedRawW);
        free(stdinBuf);
        strict_print_insert_result("failed", "target_unavailable", 0);
        return 0;
    }
    insertedRawW[wLen] = L'\0';

    WCHAR *canonInserted = NULL;
    uint32_t canonInsertedLen = 0;
    if (!strict_canonicalize_utf16(insertedRawW, (uint32_t)wLen, 0, &canonInserted, &canonInsertedLen, NULL)) {
        free(insertedRawW);
        free(stdinBuf);
        strict_print_insert_result("failed", "target_unavailable", 0);
        return 0;
    }
    WCHAR *insertedCrLf = strict_to_crlf_utf16(insertedRawW, (uint32_t)wLen, NULL);
    free(insertedRawW);
    if (!insertedCrLf) {
        free(canonInserted);
        free(stdinBuf);
        strict_print_insert_result("failed", "target_unavailable", 0);
        return 0;
    }

    /* Copy expected strings before freeing stdinBuf */
    char expEditorClass[64], expEditorRid[256], expDocRid[512], expSha256[65];
    memcpy(expEditorClass, fEditorClass, lEditorClass);
    expEditorClass[lEditorClass] = '\0';
    memcpy(expEditorRid, fEditorRid, lEditorRid);
    expEditorRid[lEditorRid] = '\0';
    memcpy(expDocRid, fDocRid, lDocRid);
    expDocRid[lDocRid] = '\0';
    memcpy(expSha256, fSha256, 64);
    expSha256[64] = '\0';
    free(stdinBuf);

    HWND expHwnd = (HWND)(uintptr_t)expHwndVal;
    HWND expEditorHwnd = (HWND)(uintptr_t)expEditorHwndVal;

    /* Step 2: Foreground wait (up to 750ms) */
    if (!IsWindow(expHwnd) || !IsWindow(expEditorHwnd)) {
        free(canonInserted);
        free(insertedCrLf);
        strict_print_insert_result("failed", "target_unavailable", 0);
        return 0;
    }
    int fgStatus = strict_wait_for_foreground((DWORD)ownerPid, expHwnd);
    if (fgStatus == STRICT_FG_WRONG_FOREGROUND) {
        free(canonInserted);
        free(insertedCrLf);
        strict_print_insert_result("failed", "target_changed", 0);
        return 0;
    }
    if (fgStatus != STRICT_FG_OK) {
        free(canonInserted);
        free(insertedCrLf);
        strict_print_insert_result("failed", "target_unavailable", 0);
        return 0;
    }

    /* Initialize COM / UIA for atomic recapture */
    HRESULT hr = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);
    if (FAILED(hr)) {
        free(canonInserted);
        free(insertedCrLf);
        strict_print_insert_result("failed", "target_unavailable", 0);
        return 0;
    }
    IUIAutomation *automation = NULL;
    hr = CoCreateInstance(
        &CLSID_CUIAutomation, NULL, CLSCTX_INPROC_SERVER,
        &IID_IUIAutomation, (void **)&automation
    );
    if (FAILED(hr) || !automation) {
        CoUninitialize();
        free(canonInserted);
        free(insertedCrLf);
        strict_print_insert_result("failed", "target_unavailable", 0);
        return 0;
    }

    /* Step 3: Atomic pre-dispatch recapture & full comparison */
    StrictSnapshot live;
    if (!strict_capture_snapshot(automation, &live, 1)) {
        IUIAutomation_Release(automation);
        CoUninitialize();
        free(canonInserted);
        free(insertedCrLf);
        strict_print_insert_result("failed", "target_unavailable", 0);
        return 0;
    }
    IUIAutomation_Release(automation);
    CoUninitialize();

    int match =
        live.rootHwnd == expHwnd &&
        live.editorHwnd == expEditorHwnd &&
        live.pid == (DWORD)expPid &&
        live.processStartTime == expProcStart &&
        strcmp(live.editorClass, expEditorClass) == 0 &&
        strcmp(live.editorRuntimeId, expEditorRid) == 0 &&
        strcmp(live.documentRuntimeId, expDocRid) == 0 &&
        live.caretOffset == expCaret &&
        live.textLength == expTextLen &&
        strcmp(live.valueSha256, expSha256) == 0 &&
        live.editable &&
        !live.isPassword &&
        !live.isReadOnly &&
        live.selectionCollapsed;

    if (!match) {
        strict_snapshot_free(&live);
        free(canonInserted);
        free(insertedCrLf);
        strict_print_insert_result("failed", "target_changed", 0);
        return 0;
    }

    if ((uint64_t)live.textLength + (uint64_t)canonInsertedLen > (uint64_t)STRICT_MAX_TEXT_LEN) {
        strict_snapshot_free(&live);
        free(canonInserted);
        free(insertedCrLf);
        strict_print_insert_result("failed", "target_unavailable", 0);
        return 0;
    }

    /* Step 4: Single bounded EM_REPLACESEL write (dispatched = true from here onward; NEVER retry!) */
    DWORD_PTR msgResult = 0;
    LRESULT sent = SendMessageTimeoutW(
        expEditorHwnd,
        EM_REPLACESEL,
        (WPARAM)TRUE,
        (LPARAM)insertedCrLf,
        SMTO_ABORTIFHUNG | SMTO_BLOCK,
        STRICT_INSERT_TIMEOUT_MS,
        &msgResult
    );
    free(insertedCrLf);

    if (sent == 0) {
        strict_snapshot_free(&live);
        free(canonInserted);
        strict_print_insert_result("uncertain", "notepad_paste_postcondition_unverified", 1);
        return 0;
    }

    /* Step 5: Postcondition readback & exact UTF-16 WCHAR witness comparison */
    if (!IsWindow(expEditorHwnd)) {
        strict_snapshot_free(&live);
        free(canonInserted);
        strict_print_insert_result("uncertain", "notepad_paste_postcondition_unverified", 1);
        return 0;
    }

    DWORD afterPid = 0;
    GetWindowThreadProcessId(expEditorHwnd, &afterPid);
    uint64_t afterProcStart = 0;
    int afterIsNotepad = 0;
    if (afterPid != (DWORD)expPid ||
        !strict_get_process_info(afterPid, &afterProcStart, &afterIsNotepad) ||
        !afterIsNotepad ||
        afterProcStart != expProcStart) {
        strict_snapshot_free(&live);
        free(canonInserted);
        strict_print_insert_result("uncertain", "notepad_paste_postcondition_unverified", 1);
        return 0;
    }

    WCHAR *afterRaw = NULL;
    uint32_t afterRawLen = 0;
    if (!strict_read_window_text_raw(expEditorHwnd, &afterRaw, &afterRawLen)) {
        strict_snapshot_free(&live);
        free(canonInserted);
        strict_print_insert_result("uncertain", "notepad_paste_postcondition_unverified", 1);
        return 0;
    }

    WCHAR *canonAfter = NULL;
    uint32_t canonAfterLen = 0;
    int canonOk = strict_canonicalize_utf16(afterRaw, afterRawLen, 0, &canonAfter, &canonAfterLen, NULL);
    free(afterRaw);

    int verified = 0;
    if (canonOk && canonAfter) {
        uint32_t expectedLen = live.textLength + canonInsertedLen;
        if (canonAfterLen == expectedLen) {
            uint32_t prefixLen = live.caretOffset;
            uint32_t suffixLen = live.textLength - live.caretOffset;
            int prefixOk = (prefixLen == 0) ||
                (memcmp(canonAfter, live.canonBuf, (size_t)prefixLen * sizeof(WCHAR)) == 0);
            int middleOk = (canonInsertedLen == 0) ||
                (memcmp(canonAfter + prefixLen, canonInserted, (size_t)canonInsertedLen * sizeof(WCHAR)) == 0);
            int suffixOk = (suffixLen == 0) ||
                (memcmp(canonAfter + prefixLen + canonInsertedLen, live.canonBuf + prefixLen, (size_t)suffixLen * sizeof(WCHAR)) == 0);
            verified = prefixOk && middleOk && suffixOk;
        }
    }

    free(canonAfter);
    strict_snapshot_free(&live);
    free(canonInserted);

    if (verified) {
        strict_print_insert_result("verified", "notepad_paste_verified", 1);
    } else {
        strict_print_insert_result("uncertain", "notepad_paste_postcondition_unverified", 1);
    }
    return 0;
}

int main(int argc, char **argv) {
    signal(SIGTERM, signal_handler);
    signal(SIGINT, signal_handler);

    if (argc >= 2 && strcmp(argv[1], "--strict-notepad-capabilities") == 0) {
        if (argc != 2) return 1;
        return strict_mode_capabilities();
    }
    if (argc >= 2 && strcmp(argv[1], "--strict-notepad-capture") == 0) {
        if (argc != 2) {
            strict_set_binary_stdio();
            fputs("null\n", stdout);
            fflush(stdout);
            return 0;
        }
        return strict_mode_capture();
    }
    if (argc >= 2 && strcmp(argv[1], "--strict-notepad-insert") == 0) {
        if (argc != 2) {
            strict_set_binary_stdio();
            strict_print_insert_result("failed", "target_unavailable", 0);
            return 0;
        }
        return strict_mode_insert();
    }

    int probe_editable = argc >= 2 && strcmp(argv[1], "--probe-editable") == 0;

    /* Read original text from stdin (consume but don't use) */
    char stdin_buf[4096];
    if (!probe_editable && fgets(stdin_buf, sizeof(stdin_buf), stdin)) {
        /* consumed */
    }

    /* Initialize COM */
    HRESULT hr = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);
    if (FAILED(hr)) {
        fprintf(stderr, "CoInitializeEx failed: 0x%lx\n", hr);
        printf("NO_ELEMENT\n");
        fflush(stdout);
        return 1;
    }

    /* Create UI Automation instance */
    IUIAutomation *automation = NULL;
    hr = CoCreateInstance(
        &CLSID_CUIAutomation, NULL, CLSCTX_INPROC_SERVER,
        &IID_IUIAutomation, (void **)&automation
    );
    if (FAILED(hr) || !automation) {
        fprintf(stderr, "Failed to create IUIAutomation: 0x%lx\n", hr);
        printf("NO_ELEMENT\n");
        fflush(stdout);
        CoUninitialize();
        return 1;
    }

    /* Get the focused element */
    IUIAutomationElement *focused = NULL;
    hr = IUIAutomation_GetFocusedElement(automation, &focused);
    if (FAILED(hr) || !focused) {
        fprintf(stderr, "Failed to get focused element: 0x%lx\n", hr);
        printf("NO_ELEMENT\n");
        fflush(stdout);
        IUIAutomation_Release(automation);
        CoUninitialize();
        return 1;
    }

    BOOL isEnabled = FALSE;
    BOOL isKeyboardFocusable = FALSE;
    BOOL isPassword = TRUE;
    if (probe_editable) {
        IUIAutomationElement_get_CurrentIsEnabled(focused, &isEnabled);
        IUIAutomationElement_get_CurrentIsKeyboardFocusable(focused, &isKeyboardFocusable);
        IUIAutomationElement_get_CurrentIsPassword(focused, &isPassword);
    }

    /* Try to get the Value pattern, then fall back to Text pattern */
    IUIAutomationValuePattern *valuePattern = NULL;
    IUIAutomationTextPattern *textPattern = NULL;
    int useTextPattern = 0;
    hr = IUIAutomationElement_GetCurrentPatternAs(
        focused, UIA_ValuePatternId,
        &IID_IUIAutomationValuePattern, (void **)&valuePattern
    );

    if (probe_editable && SUCCEEDED(hr) && valuePattern) {
        BOOL isReadOnly = TRUE;
        HRESULT readOnlyResult = IUIAutomationValuePattern_get_CurrentIsReadOnly(
            valuePattern,
            &isReadOnly
        );
        int editable = isEnabled && isKeyboardFocusable && !isPassword &&
            SUCCEEDED(readOnlyResult) && !isReadOnly &&
            !focused_has_selection(focused);
        printf("%s\n", editable ? "EDITABLE" : "NOT_EDITABLE");
        fflush(stdout);
        IUIAutomationValuePattern_Release(valuePattern);
        IUIAutomationElement_Release(focused);
        IUIAutomation_Release(automation);
        CoUninitialize();
        return 0;
    }

    BSTR lastValue = NULL;

    if (SUCCEEDED(hr) && valuePattern) {
        /* Read initial value via Value pattern */
        hr = IUIAutomationValuePattern_get_CurrentValue(valuePattern, &lastValue);
        if (SUCCEEDED(hr) && lastValue) {
            print_text_output("INITIAL_VALUE", lastValue);
        } else {
            printf("NO_VALUE\n");
            fflush(stdout);
            IUIAutomationValuePattern_Release(valuePattern);
            IUIAutomationElement_Release(focused);
            IUIAutomation_Release(automation);
            CoUninitialize();
            return 0;
        }
    } else {
        /* No Value pattern — try Text pattern (RichEdit, Monaco, WinUI, Qt, Electron) */
        hr = IUIAutomationElement_GetCurrentPatternAs(
            focused, UIA_TextPatternId,
            &IID_IUIAutomationTextPattern, (void **)&textPattern
        );
        if (SUCCEEDED(hr) && textPattern) {
            if (probe_editable) {
                CONTROLTYPEID controlType = 0;
                IUIAutomationElement_get_CurrentControlType(focused, &controlType);
                int editable = isEnabled && isKeyboardFocusable && !isPassword &&
                    text_pattern_is_writable(textPattern) &&
                    !text_pattern_has_selection(textPattern) &&
                    (controlType == UIA_EditControlTypeId ||
                     controlType == UIA_DocumentControlTypeId);
                printf("%s\n", editable ? "EDITABLE" : "NOT_EDITABLE");
                fflush(stdout);
                IUIAutomationTextPattern_Release(textPattern);
                IUIAutomationElement_Release(focused);
                IUIAutomation_Release(automation);
                CoUninitialize();
                return 0;
            }
            lastValue = read_text_pattern_value(textPattern);
            if (lastValue) {
                useTextPattern = 1;
                print_text_output("INITIAL_VALUE", lastValue);
            }
        }
        if (!useTextPattern) {
            printf("%s\n", probe_editable ? "NOT_EDITABLE" : "NO_VALUE");
            fflush(stdout);
            if (textPattern) IUIAutomationTextPattern_Release(textPattern);
            IUIAutomationElement_Release(focused);
            IUIAutomation_Release(automation);
            CoUninitialize();
            return 0;
        }
    }

    /* Poll for value changes */
    DWORD startTime = GetTickCount();

    while (running) {
        DWORD elapsed = GetTickCount() - startTime;
        if (elapsed >= TIMEOUT_MS) break;

        Sleep(POLL_INTERVAL_MS);

        BSTR currentValue = NULL;
        if (useTextPattern) {
            currentValue = read_text_pattern_value(textPattern);
        } else {
            hr = IUIAutomationValuePattern_get_CurrentValue(valuePattern, &currentValue);
            if (FAILED(hr)) currentValue = NULL;
        }
        if (!currentValue) continue;

        /* Compare with last known value */
        if (lastValue && wcscmp(currentValue, lastValue) != 0) {
            print_text_output("CHANGED", currentValue);
            SysFreeString(lastValue);
            lastValue = currentValue;
        } else {
            SysFreeString(currentValue);
        }
    }

    /* Cleanup */
    if (lastValue) SysFreeString(lastValue);
    if (valuePattern) IUIAutomationValuePattern_Release(valuePattern);
    if (textPattern) IUIAutomationTextPattern_Release(textPattern);
    if (focused) IUIAutomationElement_Release(focused);
    if (automation) IUIAutomation_Release(automation);
    CoUninitialize();

    return 0;
}
