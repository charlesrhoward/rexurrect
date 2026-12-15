// Darwin's ps joins argv with spaces. Preserve agent argument boundaries.
#include <sys/sysctl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int main(int argc, char **argv) {
    if (argc != 3 || !argv[2][0]) return 1;
    char *end;
    long pid = strtol(argv[1], &end, 10);
    if (*end || pid < 1 || pid > INT_MAX) return 1;
    int mib[] = { CTL_KERN, KERN_PROCARGS2, (int)pid };
    int limit;
    size_t length = sizeof limit;
    if (sysctlbyname("kern.argmax", &limit, &length, NULL, 0) || limit <= 0) return 1;
    length = (size_t)limit;
    char *data = malloc(length);
    if (!data || sysctl(mib, 3, data, &length, NULL, 0) || length <= sizeof(int)) return 1;
    int count;
    memcpy(&count, data, sizeof count);
    if (count < 1) return 1;
    const char *stop = data + length;
    const char *p = data + sizeof count;
    while (p < stop && *p) p++; // executable path
    while (p < stop && !*p) p++; // padding
    const char *first = p;
    // Reject a vector shifted by an empty argv[0], a changed process, or
    // truncated data. Rex provides the original argv[0] separately.
    if ((size_t)(stop - first) <= strlen(argv[2]) || strcmp(argv[2], first)) return 1;
    const char *name = strrchr(argv[2], '/');
    name = name ? name + 1 : argv[2];
    if (strcmp(name, "claude") && strcmp(name, "codex") && strcmp(name, "agy") && strcmp(name, "antigravity")) return 1;
    for (int i = 0; i < count; i++) {
        const char *nul = memchr(p, 0, (size_t)(stop - p));
        if (!nul) return 1;
        p = nul + 1;
    }
    size_t bytes = (size_t)(p - first);
    int ok = fwrite(first, 1, bytes, stdout) == bytes;
    free(data);
    return ok ? 0 : 1;
}
