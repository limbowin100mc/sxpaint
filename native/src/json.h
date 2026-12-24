// A tiny JSON reader and writer for the core's message headers: flat objects
// of strings, numbers and booleans are all the protocol uses.
#pragma once
#include <cstdio>
#include <map>
#include <string>

struct Json {
  std::map<std::string, std::string> str;
  std::map<std::string, double> num;

  bool has(const std::string& k) const { return str.count(k) || num.count(k); }
  double number(const std::string& k, double def = 0) const {
    auto it = num.find(k);
    return it == num.end() ? def : it->second;
  }
  std::string text(const std::string& k, const std::string& def = "") const {
    auto it = str.find(k);
    return it == str.end() ? def : it->second;
  }
  bool flag(const std::string& k, bool def = false) const {
    auto it = num.find(k);
    return it == num.end() ? def : it->second != 0;
  }
};

inline void skipWs(const std::string& s, size_t& i) {
  while (i < s.size() && (s[i] == ' ' || s[i] == '\n' || s[i] == '\r' || s[i] == '\t')) i++;
}

inline bool readString(const std::string& s, size_t& i, std::string& out) {
  if (i >= s.size() || s[i] != '"') return false;
  i++;
  out.clear();
  while (i < s.size() && s[i] != '"') {
    char c = s[i++];
    if (c == '\\' && i < s.size()) {
      char e = s[i++];
      switch (e) {
        case 'n': out += '\n'; break;
        case 't': out += '\t'; break;
        case 'r': out += '\r'; break;
        case 'u': i += 4; out += '?'; break;
        default: out += e;
      }
    } else {
      out += c;
    }
  }
  if (i >= s.size()) return false;
  i++;
  return true;
}

/** Parses one flat object. Nested values are skipped over. */
inline bool parseJson(const std::string& s, Json& out) {
  size_t i = 0;
  skipWs(s, i);
  if (i >= s.size() || s[i] != '{') return false;
  i++;
  for (;;) {
    skipWs(s, i);
    if (i < s.size() && s[i] == '}') return true;
    std::string key;
    if (!readString(s, i, key)) return false;
    skipWs(s, i);
    if (i >= s.size() || s[i] != ':') return false;
    i++;
    skipWs(s, i);
    if (i >= s.size()) return false;
    char c = s[i];
    if (c == '"') {
      std::string v;
      if (!readString(s, i, v)) return false;
      out.str[key] = v;
    } else if (s.compare(i, 4, "true") == 0) {
      out.num[key] = 1;
      i += 4;
    } else if (s.compare(i, 5, "false") == 0) {
      out.num[key] = 0;
      i += 5;
    } else if (s.compare(i, 4, "null") == 0) {
      i += 4;
    } else if (c == '{' || c == '[') {
      int depth = 0;
      bool inStr = false;
      for (; i < s.size(); i++) {
        char d = s[i];
        if (inStr) {
          if (d == '\\') i++;
          else if (d == '"') inStr = false;
        } else if (d == '"') inStr = true;
        else if (d == '{' || d == '[') depth++;
        else if ((d == '}' || d == ']') && --depth == 0) { i++; break; }
      }
    } else {
      char* end = nullptr;
      double v = std::strtod(s.c_str() + i, &end);
      if (end == s.c_str() + i) return false;
      out.num[key] = v;
      i = end - s.c_str();
    }
    skipWs(s, i);
    if (i < s.size() && s[i] == ',') { i++; continue; }
    if (i < s.size() && s[i] == '}') return true;
    return false;
  }
}

/** Builds a flat object. */
struct JsonOut {
  std::string body;
  JsonOut& key(const char* k) {
    body += body.empty() ? "{" : ",";
    body += '"';
    body += k;
    body += "\":";
    return *this;
  }
  JsonOut& set(const char* k, double v) {
    char buf[64];
    std::snprintf(buf, sizeof buf, "%.17g", v);
    key(k).body += buf;
    return *this;
  }
  JsonOut& set(const char* k, bool v) {
    key(k).body += v ? "true" : "false";
    return *this;
  }
  JsonOut& set(const char* k, const std::string& v) {
    key(k).body += '"';
    for (char c : v) {
      if (c == '"' || c == '\\') { body += '\\'; body += c; }
      else if (c == '\n') body += "\\n";
      else if ((unsigned char)c < 0x20) body += ' ';
      else body += c;
    }
    body += '"';
    return *this;
  }
  JsonOut& set(const char* k, const char* v) { return set(k, std::string(v)); }
  std::string str() const { return body.empty() ? "{}" : body + "}"; }
};
