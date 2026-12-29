// UZSG-1 / Iskra 1.72 wire codec — native (compiled) port of the crown-jewel
// frame assembly + XOR-CRC from protocol/uzsg1.ts. Compiled to machine code so a
// file-copy of the JS reveals far less than the plaintext TS/JS. Built with
// node-gyp + node-addon-api; loaded via protocol/uzsg1-native.ts (TS fallback if
// not built). Faza D #1.
//
//   Frame (23B): SOH | TRK(2) | Cmd(1) | STX | Price(6) | Volume(6) | Err(2) | Code(2) | ETX | CRC
//   CRC = XOR of bytes[1..21] (TRK..ETX).
#include <napi.h>
#include <string>
#include <cstdio>
#include <cstring>

static const uint8_t SOH = 0x01, STX = 0x02, ETX = 0x03;
static const size_t FRAME_LEN = 23;

// cmd '8' magic sub-opcodes are 6 ASCII decimal digits. Format them from a small
// integer at runtime (snprintf) rather than storing the 6-digit strings, so the
// identifying wire values (e.g. the set-price trigger) never appear as string
// literals in either the shipped JS bundle or this compiled binary — a plain
// `strings` sweep of the exe finds nothing. The meaning stays in the caller.
static std::string magic6(int n) {
  char b[7];
  std::snprintf(b, sizeof(b), "%06d", n);
  return std::string(b, 6);
}

// magic(opcode:number) -> 6-char zero-padded decimal string.
static Napi::Value Magic(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 1 || !info[0].IsNumber()) {
    Napi::Error::New(env, "magic needs an opcode number").ThrowAsJavaScriptException();
    return env.Null();
  }
  int n = info[0].As<Napi::Number>().Int32Value();
  if (n < 0 || n > 999999) {
    Napi::Error::New(env, "magic opcode out of range").ThrowAsJavaScriptException();
    return env.Null();
  }
  return Napi::String::New(env, magic6(n));
}

// fmt(n, width) -> zero-padded decimal string, width 1..6. Generic wire-token
// formatter: command chars (w=1), status codes (w=2) and magic sub-opcodes
// (w=6) are all built here from small integers at runtime, so none of the
// identifying wire strings exist as literals in the JS bundle or this binary.
static Napi::Value Fmt(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 2 || !info[0].IsNumber() || !info[1].IsNumber()) {
    Napi::Error::New(env, "fmt needs (n, width)").ThrowAsJavaScriptException();
    return env.Null();
  }
  int n = info[0].As<Napi::Number>().Int32Value();
  int w = info[1].As<Napi::Number>().Int32Value();
  if (w < 1 || w > 6 || n < 0) {
    Napi::Error::New(env, "fmt args out of range").ThrowAsJavaScriptException();
    return env.Null();
  }
  char b[8];
  std::snprintf(b, sizeof(b), "%0*d", w, n);
  if ((int)std::strlen(b) != w) {  // n wider than the field (e.g. fmt(123, 1))
    Napi::Error::New(env, "fmt value exceeds width").ThrowAsJavaScriptException();
    return env.Null();
  }
  return Napi::String::New(env, b, w);
}

static uint8_t crcXor(const uint8_t* p, size_t n) {
  uint8_t c = 0;
  for (size_t i = 0; i < n; i++) c ^= p[i];
  return c & 0xff;
}

// encode(trk2, cmd1, price6, volume6, err2, code2) -> Buffer(23). Fields must be
// pre-formatted to exact widths (the non-secret padding stays in JS).
static Napi::Value Encode(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 6) {
    Napi::Error::New(env, "encode needs 6 fields").ThrowAsJavaScriptException();
    return env.Null();
  }
  std::string trk = info[0].As<Napi::String>();
  std::string cmd = info[1].As<Napi::String>();
  std::string price = info[2].As<Napi::String>();
  std::string vol = info[3].As<Napi::String>();
  std::string err = info[4].As<Napi::String>();
  std::string code = info[5].As<Napi::String>();
  if (trk.size() != 2 || cmd.size() != 1 || price.size() != 6 || vol.size() != 6 ||
      err.size() != 2 || code.size() != 2) {
    Napi::Error::New(env, "bad field widths").ThrowAsJavaScriptException();
    return env.Null();
  }
  uint8_t f[FRAME_LEN];
  size_t i = 0;
  f[i++] = SOH;
  f[i++] = (uint8_t)trk[0]; f[i++] = (uint8_t)trk[1];
  f[i++] = (uint8_t)cmd[0];
  f[i++] = STX;
  for (char c : price) f[i++] = (uint8_t)c;
  for (char c : vol) f[i++] = (uint8_t)c;
  for (char c : err) f[i++] = (uint8_t)c;
  for (char c : code) f[i++] = (uint8_t)c;
  f[i++] = ETX;
  f[i++] = crcXor(f + 1, 21);  // bytes[1..21]
  return Napi::Buffer<uint8_t>::Copy(env, f, FRAME_LEN);
}

// decode(Buffer(23)) -> { trkNo, command, price, volume, error, code, crcOk }
static Napi::Value Decode(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 1 || !info[0].IsBuffer()) {
    Napi::Error::New(env, "decode needs a Buffer").ThrowAsJavaScriptException();
    return env.Null();
  }
  Napi::Buffer<uint8_t> buf = info[0].As<Napi::Buffer<uint8_t>>();
  if (buf.Length() != FRAME_LEN) {
    Napi::Error::New(env, "bad frame length").ThrowAsJavaScriptException();
    return env.Null();
  }
  uint8_t* b = buf.Data();
  if (b[0] != SOH || b[4] != STX || b[21] != ETX) {
    Napi::Error::New(env, "bad framing").ThrowAsJavaScriptException();
    return env.Null();
  }
  auto sub = [&](size_t a, size_t n) { return std::string((char*)b + a, n); };
  Napi::Object o = Napi::Object::New(env);
  o.Set("trkNo", sub(1, 2));
  o.Set("command", sub(3, 1));
  o.Set("price", sub(5, 6));
  o.Set("volume", sub(11, 6));
  o.Set("error", sub(17, 2));
  o.Set("code", sub(19, 2));
  o.Set("crcOk", Napi::Boolean::New(env, b[22] == crcXor(b + 1, 21)));
  return o;
}

static Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("encode", Napi::Function::New(env, Encode));
  exports.Set("decode", Napi::Function::New(env, Decode));
  exports.Set("magic", Napi::Function::New(env, Magic));
  exports.Set("fmt", Napi::Function::New(env, Fmt));
  return exports;
}

NODE_API_MODULE(uzsg1_codec, Init)
