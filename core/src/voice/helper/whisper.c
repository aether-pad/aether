// aether-whisper — whisper.cpp kept warm. The model is loaded once and every
// utterance after that skips the load (a quarter second for base.en, over a
// second for small.en on an Intel Mac). It talks to the daemon over pipes only:
// no port, no file, nothing kept.
//
//   aether-whisper <model.bin> <threads>
//
//   stdin   one job per header line, then the audio:
//             T <id> <samples> <beam 0|1> <lang> <base64 prompt or ->\n  followed by <samples> int16 LE
//             X <id>\n   abandon that job (running or queued)
//   stdout  one JSON line per job:
//             {"id":"…","text":"…","conf":0.91,"nsp":0.02,"ms":312}
//             {"id":"…","error":"aborted"}
//           and {"ready":true,"multilingual":false} once the model is loaded.
//
// conf is the mean probability of the text tokens (0..1); nsp is Whisper's own
// "no speech" probability of the first segment. The daemon uses both to throw
// away noise and to ask again instead of guessing.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <pthread.h>
#include <time.h>
#include "whisper.h"
#include "ggml-backend.h"

typedef struct Job { char id[64]; int16_t *pcm; int n; int beam; char lang[8]; char *prompt; struct Job *next; } Job;

static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t cv = PTHREAD_COND_INITIALIZER;
static Job *head = NULL, *tail = NULL;
static char running[64] = "";
static volatile int cancel_running = 0;
static int eof = 0;
static pthread_mutex_t out_mu = PTHREAD_MUTEX_INITIALIZER;

static void quiet(enum ggml_log_level level, const char *text, void *ud) { (void)level; (void)text; (void)ud; }

static void json_str(FILE *f, const char *s) {
  fputc('"', f);
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
    if (*p == '"' || *p == '\\') { fputc('\\', f); fputc(*p, f); }
    else if (*p == '\n') fputs("\\n", f);
    else if (*p == '\r' || *p == '\t') fputc(' ', f);
    else if (*p < 0x20) continue;
    else fputc(*p, f);
  }
  fputc('"', f);
}

static void reply_error(const char *id, const char *err) {
  pthread_mutex_lock(&out_mu);
  fputs("{\"id\":", stdout); json_str(stdout, id); fputs(",\"error\":", stdout); json_str(stdout, err); fputs("}\n", stdout); fflush(stdout);
  pthread_mutex_unlock(&out_mu);
}

static int b64val(int c) {
  if (c >= 'A' && c <= 'Z') return c - 'A';
  if (c >= 'a' && c <= 'z') return c - 'a' + 26;
  if (c >= '0' && c <= '9') return c - '0' + 52;
  if (c == '+') return 62;
  if (c == '/') return 63;
  return -1;
}
static char *b64dec(const char *s) {
  size_t n = strlen(s);
  char *out = malloc(n + 1);
  size_t o = 0; int acc = 0, bits = 0;
  for (size_t i = 0; i < n; i++) {
    int v = b64val((unsigned char)s[i]);
    if (v < 0) continue;
    acc = (acc << 6) | v; bits += 6;
    if (bits >= 8) { bits -= 8; out[o++] = (char)((acc >> bits) & 0xff); }
  }
  out[o] = 0;
  return out;
}

static void free_job(Job *j) { if (!j) return; free(j->pcm); free(j->prompt); free(j); }

static bool should_abort(void *ud) { (void)ud; return cancel_running != 0; }

static double now_ms(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1000.0 + t.tv_nsec / 1e6; }

static void *reader(void *arg) {
  (void)arg;
  char line[8192];
  while (fgets(line, sizeof line, stdin)) {
    line[strcspn(line, "\n")] = 0;
    if (line[0] == 'X' && line[1] == ' ') {
      const char *id = line + 2;
      pthread_mutex_lock(&mu);
      if (strcmp(running, id) == 0) cancel_running = 1;
      Job *prev = NULL, *j = head;
      while (j) {
        if (strcmp(j->id, id) == 0) {
          Job *next = j->next;
          if (prev) prev->next = next; else head = next;
          if (tail == j) tail = prev;
          reply_error(j->id, "aborted"); free_job(j);
          j = next; continue;
        }
        prev = j; j = j->next;
      }
      pthread_mutex_unlock(&mu);
      continue;
    }
    if (line[0] != 'T' || line[1] != ' ') continue;
    Job *j = calloc(1, sizeof(Job));
    char p64[8192] = "";
    if (sscanf(line + 2, "%63s %d %d %7s %8191s", j->id, &j->n, &j->beam, j->lang, p64) < 4 || j->n < 0 || j->n > 16000 * 120) { free(j); break; }
    j->pcm = malloc((size_t)j->n * sizeof(int16_t) + 2);
    size_t got = fread(j->pcm, sizeof(int16_t), (size_t)j->n, stdin);
    if ((int)got != j->n) { free_job(j); break; }
    j->prompt = strcmp(p64, "-") == 0 || !p64[0] ? NULL : b64dec(p64);
    pthread_mutex_lock(&mu);
    if (tail) tail->next = j; else head = j;
    tail = j;
    pthread_cond_signal(&cv);
    pthread_mutex_unlock(&mu);
  }
  pthread_mutex_lock(&mu);
  eof = 1; cancel_running = 1;
  pthread_cond_signal(&cv);
  pthread_mutex_unlock(&mu);
  return NULL;
}

int main(int argc, char **argv) {
  if (argc < 2) { fprintf(stderr, "usage: aether-whisper <model.bin> [threads]\n"); return 2; }
  int threads = argc > 2 ? atoi(argv[2]) : 4;
  if (threads < 1) threads = 4;
  whisper_log_set(quiet, NULL);
  ggml_log_set(quiet, NULL);
  ggml_backend_load_all();
  struct whisper_context_params cp = whisper_context_default_params();
  cp.flash_attn = true;
  struct whisper_context *ctx = whisper_init_from_file_with_params(argv[1], cp);
  if (!ctx) { printf("{\"ready\":false,\"error\":\"could not load the speech model\"}\n"); fflush(stdout); return 1; }
  printf("{\"ready\":true,\"multilingual\":%s}\n", whisper_is_multilingual(ctx) ? "true" : "false");
  fflush(stdout);

  pthread_t rt;
  pthread_create(&rt, NULL, reader, NULL);
  const whisper_token eot = whisper_token_eot(ctx);

  for (;;) {
    pthread_mutex_lock(&mu);
    while (!head && !eof) pthread_cond_wait(&cv, &mu);
    if (!head && eof) { pthread_mutex_unlock(&mu); break; }
    Job *j = head; head = j->next; if (!head) tail = NULL;
    snprintf(running, sizeof running, "%s", j->id);
    cancel_running = 0;
    pthread_mutex_unlock(&mu);

    // Whisper wants at least a second; short clips are padded with silence.
    int n = j->n < 17600 ? 17600 : j->n;
    float *f = calloc((size_t)n, sizeof(float));
    for (int i = 0; i < j->n; i++) f[i] = j->pcm[i] / 32768.0f;

    struct whisper_full_params p = whisper_full_default_params(j->beam ? WHISPER_SAMPLING_BEAM_SEARCH : WHISPER_SAMPLING_GREEDY);
    p.n_threads = threads;
    p.no_context = true;
    p.no_timestamps = true;
    p.single_segment = false;
    p.print_progress = p.print_realtime = p.print_special = p.print_timestamps = false;
    p.suppress_blank = true;
    p.suppress_nst = true;
    p.language = strcmp(j->lang, "auto") == 0 ? NULL : j->lang;
    p.detect_language = false;
    p.initial_prompt = j->prompt;
    // The encoder normally covers a fixed 30 s window; shrinking it to the clip is most of the speed.
    double sec = n / 16000.0;
    int actx = (int)(sec * 50) + 160; if (actx < 384) actx = 384; if (actx > 1500) actx = 1500;
    p.audio_ctx = actx;
    if (j->beam) { p.beam_search.beam_size = 5; p.greedy.best_of = 5; }
    else { p.greedy.best_of = 1; p.temperature_inc = 0.0f; }
    p.abort_callback = should_abort;
    p.abort_callback_user_data = NULL;

    double t0 = now_ms();
    int rc = whisper_full(ctx, p, f, n);
    free(f);
    pthread_mutex_lock(&mu);
    int aborted = cancel_running;
    running[0] = 0; cancel_running = 0;
    pthread_mutex_unlock(&mu);
    if (aborted) { reply_error(j->id, "aborted"); free_job(j); continue; }
    if (rc != 0) { reply_error(j->id, "transcription failed"); free_job(j); continue; }

    size_t cap = 4096, len = 0;
    char *text = malloc(cap); text[0] = 0;
    double psum = 0; int pn = 0;
    int segs = whisper_full_n_segments(ctx);
    for (int s = 0; s < segs; s++) {
      const char *t = whisper_full_get_segment_text(ctx, s);
      size_t tl = strlen(t);
      if (len + tl + 1 >= cap) { cap = (len + tl + 1) * 2; text = realloc(text, cap); }
      memcpy(text + len, t, tl + 1); len += tl;
      int nt = whisper_full_n_tokens(ctx, s);
      for (int k = 0; k < nt; k++) {
        if (whisper_full_get_token_id(ctx, s, k) >= eot) continue; // timestamps and control tokens
        psum += whisper_full_get_token_p(ctx, s, k); pn++;
      }
    }
    float nsp = segs > 0 ? whisper_full_get_segment_no_speech_prob(ctx, 0) : 1.0f;
    pthread_mutex_lock(&out_mu);
    printf("{\"id\":"); json_str(stdout, j->id);
    printf(",\"text\":"); json_str(stdout, text);
    printf(",\"conf\":%.3f,\"nsp\":%.3f,\"ms\":%d}\n", pn ? psum / pn : 0.0, nsp, (int)(now_ms() - t0));
    fflush(stdout);
    pthread_mutex_unlock(&out_mu);
    free(text);
    free_job(j);
  }
  whisper_free(ctx);
  return 0;
}
