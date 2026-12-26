#pragma once

/* This header and sqlite3.c come from the same verified amalgamation. */
#include <sqlite3.h>

#if SQLITE_VERSION_NUMBER != 3055000 || SQLITE_THREADSAFE != 1 || !defined(SQLITE_OMIT_LOAD_EXTENSION)
#error "Build the pinned, thread-safe SQLite engine using native/build.mjs"
#endif
