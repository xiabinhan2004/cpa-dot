#if defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#else
#include <dlfcn.h>
#endif
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct { void *ptr; size_t len; } buffer;
typedef int (*host_call_fn)(void *, const char *, const uint8_t *, size_t, buffer *);
typedef void (*free_fn)(void *, size_t);
typedef int (*plugin_call_fn)(const char *, const uint8_t *, size_t, buffer *);
typedef void (*shutdown_fn)(void);
typedef struct { uint32_t abi_version; void *ctx; host_call_fn call; free_fn free_buffer; } host_api;
typedef struct { uint32_t abi_version; plugin_call_fn call; free_fn free_buffer; shutdown_fn shutdown; } plugin_api;
typedef int (*init_fn)(const host_api *, plugin_api *);

static int host_call(void *ctx, const char *method, const uint8_t *request,
                     size_t length, buffer *response) {
    (void)ctx; (void)method; (void)request; (void)length; (void)response;
    return 1;
}
static void host_free(void *ptr, size_t length) { (void)length; free(ptr); }

int main(int argc, char **argv) {
    if (argc != 3) {
        fprintf(stderr, "usage: %s LIBRARY VERSION\n", argv[0]);
        return 2;
    }
#if defined(_WIN32)
    HMODULE library = LoadLibraryA(argv[1]);
    if (!library) { fprintf(stderr, "LoadLibrary failed: %lu\n", (unsigned long)GetLastError()); return 1; }
    FARPROC symbol = GetProcAddress(library, "cliproxy_plugin_init");
    init_fn init = NULL;
    /* memcpy rather than a cast keeps /W4 quiet about function-pointer conversions. */
    _Static_assert(sizeof(symbol) == sizeof(init), "FARPROC and init_fn must have equal size");
    memcpy(&init, &symbol, sizeof(init));
#else
    void *library = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
    if (!library) { fprintf(stderr, "dlopen: %s\n", dlerror()); return 1; }
    init_fn init = (init_fn)dlsym(library, "cliproxy_plugin_init");
#endif
    int valid = 0;
    plugin_api plugin = {0};
    if (!init) { fprintf(stderr, "plugin init symbol missing\n"); goto done; }
    host_api host = {1, NULL, host_call, host_free};
    if (init(&host, &plugin) != 0 || plugin.abi_version != 1 ||
        !plugin.call || !plugin.free_buffer || !plugin.shutdown) {
        fprintf(stderr, "plugin ABI initialization failed\n");
        goto done;
    }
    buffer response = {0};
    const char lifecycle[] = "{\"schema_version\":6}";
    if (plugin.call("plugin.register", (const uint8_t *)lifecycle, sizeof(lifecycle) - 1, &response) == 0 &&
        response.ptr && response.len) {
        char *json = malloc(response.len + 1);
        if (json) {
            memcpy(json, response.ptr, response.len);
            json[response.len] = '\0';
            char version[128];
            int written = snprintf(version, sizeof(version), "\"Version\":\"%s\"", argv[2]);
            valid = written > 0 && (size_t)written < sizeof(version) &&
                    strstr(json, "\"ok\":true") && strstr(json, "\"schema_version\":6") &&
                    strstr(json, "\"Name\":\"dot\"") && strstr(json, version);
            if (!valid) fprintf(stderr, "unexpected plugin.register response: %s\n", json);
            free(json);
        }
    }
    if (response.ptr) plugin.free_buffer(response.ptr, response.len);
    plugin.shutdown();
    if (!valid) fprintf(stderr, "plugin.register smoke failed\n");
done:
#if defined(_WIN32)
    FreeLibrary(library);
#else
    dlclose(library);
#endif
    return valid ? 0 : 1;
}
