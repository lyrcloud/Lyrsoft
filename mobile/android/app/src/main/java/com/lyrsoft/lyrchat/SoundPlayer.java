package com.lyrsoft.lyrchat;

import android.app.Activity;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.media.ToneGenerator;
import android.net.Uri;

/**
 * Lyr Chat's sounds while the app is open, played the way a phone plays them, so the phone's own volume
 * controls them: the ringtone at ring volume, message tones at notification volume, and the "ringing"
 * the caller hears (ringback) inside the call at call volume, from the same earpiece or loudspeaker as
 * the call. The volume keys adjust whichever of these is playing (see LyrAppPlugin).
 */
final class SoundPlayer {
    private static MediaPlayer player;
    private static ToneGenerator ringback;

    private SoundPlayer() {}

    /** kind: "ring" (loops) or "tone"; name: a res/raw file such as ring_marimba; volume 0..1. */
    static synchronized void play(Activity activity, String kind, String name, float volume) {
        stop(activity);
        int id = activity.getResources().getIdentifier(name, "raw", activity.getPackageName());
        if (id == 0) return;
        boolean ring = "ring".equals(kind);
        try {
            MediaPlayer mp = new MediaPlayer();
            mp.setAudioAttributes(new AudioAttributes.Builder()
                .setUsage(ring ? AudioAttributes.USAGE_NOTIFICATION_RINGTONE : AudioAttributes.USAGE_NOTIFICATION_COMMUNICATION_INSTANT)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build());
            mp.setDataSource(activity, Uri.parse("android.resource://" + activity.getPackageName() + "/raw/" + name));
            mp.setLooping(ring);
            float v = Math.max(0f, Math.min(1f, volume));
            mp.setVolume(v, v);
            mp.setOnCompletionListener(done -> {
                synchronized (SoundPlayer.class) {
                    if (player == done) player = null;
                }
                done.release();
            });
            mp.prepare();
            mp.start();
            player = mp;
            if (ring) activity.runOnUiThread(() -> activity.setVolumeControlStream(AudioManager.STREAM_RING));
        } catch (Exception ignored) {}
    }

    /** The caller's "ringing" tone, in the call's sound path at call volume. */
    static synchronized void ringback(Activity activity, boolean on, boolean video) {
        if (ringback != null) {
            ringback.stopTone();
            ringback.release();
            ringback = null;
        }
        if (!on) return;
        if (!CallAudio.active) CallAudio.start(activity, video, video);
        try {
            ringback = new ToneGenerator(AudioManager.STREAM_VOICE_CALL, 70);
            ringback.startTone(ToneGenerator.TONE_SUP_RINGTONE);
        } catch (Exception ignored) {
            ringback = null;
        }
    }

    static synchronized void stop(Activity activity) {
        if (player != null) {
            try {
                player.stop();
            } catch (Exception ignored) {}
            player.release();
            player = null;
        }
        // Back to the call's volume in a call, otherwise the default (media).
        activity.runOnUiThread(() -> activity.setVolumeControlStream(CallAudio.active ? AudioManager.STREAM_VOICE_CALL : AudioManager.USE_DEFAULT_STREAM_TYPE));
    }
}
