import os

/// #903: the background Acknowledge's steps inside the Kit, in the app's
/// MG884 log category (subsystem com.meatgeek.ios). Default level; no tokens
/// or personal data.
let mg884Kit = Logger(subsystem: "com.meatgeek.ios", category: "MG884")
