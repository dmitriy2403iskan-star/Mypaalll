package com.mypal.app;

import android.content.Context;
import android.content.Intent;
import android.media.AudioManager;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.util.Log;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;

/**
 * Голосовой режим: непрерывно слушает микрофон системным распознавателем Android (бесплатно, без ключей)
 * и отправляет каждую фразу pal'у через локальный сервер — как сообщение из чата.
 * Живёт в NodeService, поэтому работает и когда на экране Minecraft.
 */
public class VoiceInput {
    private static VoiceInput instance;
    private final Context ctx;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private SpeechRecognizer rec;
    private boolean on = false;
    private int palId;
    private String from = "";
    private boolean echo = true;
    private String lang = "ru-RU";
    private String last = "";
    private int errorsInRow = 0;
    private int savedVolume = -1;

    private VoiceInput(Context c) { ctx = c.getApplicationContext(); }

    static synchronized VoiceInput get(Context c) {
        if (instance == null) instance = new VoiceInput(c);
        return instance;
    }

    static boolean available(Context c) { return SpeechRecognizer.isRecognitionAvailable(c); }

    boolean isOn() { return on; }
    String lastText() { return last; }

    void start(int palId, String from, boolean echo, String lang) {
        this.palId = palId;
        this.from = from == null ? "" : from;
        this.echo = echo;
        this.lang = lang == null || lang.isEmpty() ? "ru-RU" : lang;
        ui.post(() -> {
            if (on) return;
            on = true;
            errorsInRow = 0;
            muteBeep(true);
            listen();
        });
    }

    void stop() {
        ui.post(() -> {
            on = false;
            if (rec != null) { try { rec.cancel(); rec.destroy(); } catch (Exception ignored) { } rec = null; }
            muteBeep(false);
        });
    }

    /** Системный «бип» при каждом старте распознавания в непрерывном режиме раздражает — приглушаем поток уведомлений. */
    private void muteBeep(boolean mute) {
        try {
            AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
            if (mute && savedVolume < 0) { savedVolume = am.getStreamVolume(AudioManager.STREAM_SYSTEM); am.setStreamVolume(AudioManager.STREAM_SYSTEM, 0, 0); }
            else if (!mute && savedVolume >= 0) { am.setStreamVolume(AudioManager.STREAM_SYSTEM, savedVolume, 0); savedVolume = -1; }
        } catch (Exception ignored) { }
    }

    private void listen() {
        if (!on) return;
        try {
            if (rec == null) {
                rec = SpeechRecognizer.createSpeechRecognizer(ctx);
                rec.setRecognitionListener(listener);
            }
            Intent i = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
            i.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
            i.putExtra(RecognizerIntent.EXTRA_LANGUAGE, lang);
            i.putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
            i.putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, ctx.getPackageName());
            i.putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 1200L);
            rec.startListening(i);
        } catch (Exception e) {
            Log.w(NodeService.TAG, "voice: " + e);
            again(1500);
        }
    }

    private void again(long ms) { if (on) ui.postDelayed(this::listen, ms); }

    private final RecognitionListener listener = new RecognitionListener() {
        @Override public void onResults(Bundle b) {
            errorsInRow = 0;
            ArrayList<String> r = b.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
            if (r != null && !r.isEmpty() && !r.get(0).trim().isEmpty()) send(r.get(0).trim());
            again(150);
        }
        @Override public void onError(int error) {
            // «ничего не сказали» и «тишина» — обычное дело, сразу слушаем снова; занят/нет сети — с паузой
            boolean quiet = error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT;
            if (!quiet) errorsInRow++;
            if (error == SpeechRecognizer.ERROR_RECOGNIZER_BUSY || error == SpeechRecognizer.ERROR_CLIENT) {
                if (rec != null) { try { rec.destroy(); } catch (Exception ignored) { } rec = null; }
            }
            if (error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS) { on = false; last = "нет доступа к микрофону"; muteBeep(false); return; }
            again(quiet ? 100 : Math.min(10000, 800L * errorsInRow));
        }
        @Override public void onReadyForSpeech(Bundle b) { }
        @Override public void onBeginningOfSpeech() { }
        @Override public void onRmsChanged(float v) { }
        @Override public void onBufferReceived(byte[] bytes) { }
        @Override public void onEndOfSpeech() { }
        @Override public void onPartialResults(Bundle b) { }
        @Override public void onEvent(int t, Bundle b) { }
    };

    private void send(String text) {
        last = text;
        final String body = "{\"text\":" + json(text) + ",\"from\":" + json(from) + ",\"echo\":" + echo + ",\"voice\":true}";
        new Thread(() -> {
            try {
                HttpURLConnection c = (HttpURLConnection) new URL("http://127.0.0.1:" + NodeService.PORT + "/api/pals/" + palId + "/chat").openConnection();
                c.setRequestMethod("POST");
                c.setDoOutput(true);
                c.setConnectTimeout(2000);
                c.setReadTimeout(5000);
                c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                try (OutputStream o = c.getOutputStream()) { o.write(body.getBytes(StandardCharsets.UTF_8)); }
                c.getResponseCode();
                c.disconnect();
            } catch (Exception e) { Log.w(NodeService.TAG, "voice send: " + e); }
        }, "voice-send").start();
    }

    private static String json(String s) {
        StringBuilder b = new StringBuilder("\"");
        for (char ch : s.toCharArray()) {
            if (ch == '"' || ch == '\\') b.append('\\').append(ch);
            else if (ch < 0x20) b.append(String.format("\\u%04x", (int) ch));
            else b.append(ch);
        }
        return b.append('"').toString();
    }
}
