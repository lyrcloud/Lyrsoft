package com.lyrsoft.lyrchat;

import android.app.Activity;
import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.view.WindowManager;
import java.util.List;

/**
 * Sound for calls in the app, like a phone call: the call's audio goes to the earpiece, the
 * loudspeaker, or a Bluetooth or wired headset. Voice calls start on the earpiece (the screen goes
 * dark when the phone is at your ear); video calls start on the loudspeaker; Lyr Chat's Speaker button
 * switches (LyrAppPlugin.callSpeaker).
 *
 * The WebView's own audio code also routes call sound (to the loudspeaker by default) and does it
 * again whenever the microphone restarts or a device comes or goes, which made sound jump between
 * earpiece and speaker. So while a call is on, a watchdog keeps the route the person chose, and
 * plugging in or connecting a headset moves the call to it (unplugging moves it back), as on a phone.
 * Other apps' music pauses for the call (audio focus).
 */
final class CallAudio {
    private static PowerManager.WakeLock proximity;
    private static final Handler main = new Handler(Looper.getMainLooper());
    private static Activity host;
    private static AudioFocusRequest focus;
    private static AudioDeviceCallback deviceWatch;
    static volatile boolean active = false;
    static volatile boolean speaker = false;
    static volatile boolean video = false;
    /** Told when the route changes by itself (a headset came or went), with the new route. */
    static volatile RouteListener listener;

    interface RouteListener {
        void changed(String route, boolean speaker);
    }

    private CallAudio() {}

    static AudioManager am(Context ctx) {
        return (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
    }

    private static boolean isHeadsetType(int t) {
        return t == AudioDeviceInfo.TYPE_BLUETOOTH_SCO
            || t == AudioDeviceInfo.TYPE_WIRED_HEADSET
            || t == AudioDeviceInfo.TYPE_WIRED_HEADPHONES
            || t == AudioDeviceInfo.TYPE_USB_HEADSET
            || (Build.VERSION.SDK_INT >= 31 && t == AudioDeviceInfo.TYPE_BLE_HEADSET);
    }

    private static boolean isBluetooth(int t) {
        return t == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || t == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP || (Build.VERSION.SDK_INT >= 31 && t == AudioDeviceInfo.TYPE_BLE_HEADSET);
    }

    /** A headset is connected: "bluetooth", "headset" or null. */
    static String headset(Context ctx) {
        AudioManager am = am(ctx);
        String found = null;
        if (Build.VERSION.SDK_INT >= 31) {
            for (AudioDeviceInfo d : am.getAvailableCommunicationDevices()) {
                if (!isHeadsetType(d.getType())) continue;
                if (isBluetooth(d.getType())) return "bluetooth";
                found = "headset";
            }
            return found;
        }
        for (AudioDeviceInfo d : am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
            int t = d.getType();
            if (t == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || t == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP) return "bluetooth";
            if (isHeadsetType(t)) found = "headset";
        }
        return found;
    }

    static synchronized void start(Activity activity, boolean withVideo, boolean onSpeaker) {
        host = activity;
        video = withVideo;
        AudioManager am = am(activity);
        if (!active) {
            active = true;
            requestFocus(am);
            watchDevices(am);
            main.removeCallbacks(watchdog);
            main.postDelayed(watchdog, 1000);
        }
        am.setMode(AudioManager.MODE_IN_COMMUNICATION);
        // A headset that's already connected wins over the speaker, like a phone call.
        route(activity, onSpeaker && headset(activity) == null);
        // The volume keys now change the call's volume (not media).
        activity.runOnUiThread(() -> {
            activity.getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            activity.setVolumeControlStream(AudioManager.STREAM_VOICE_CALL);
        });
    }

    /** The call's volume as 0..1; level >= 0 sets it first (the in-call slider). */
    static float volume(Context ctx, float level) {
        AudioManager am = am(ctx);
        int max = am.getStreamMaxVolume(AudioManager.STREAM_VOICE_CALL);
        int min = Build.VERSION.SDK_INT >= 28 ? am.getStreamMinVolume(AudioManager.STREAM_VOICE_CALL) : 1;
        if (level >= 0) {
            int v = Math.max(min, Math.min(max, Math.round(level * max)));
            try {
                am.setStreamVolume(AudioManager.STREAM_VOICE_CALL, v, 0);
            } catch (SecurityException ignored) {}
        }
        return max == 0 ? 1f : am.getStreamVolume(AudioManager.STREAM_VOICE_CALL) / (float) max;
    }

    /** The device the call should use now (Android 12+). */
    private static AudioDeviceInfo wanted(AudioManager am, boolean onSpeaker) {
        List<AudioDeviceInfo> devices = am.getAvailableCommunicationDevices();
        AudioDeviceInfo earpiece = null, headsetDevice = null, speakerDevice = null;
        for (AudioDeviceInfo d : devices) {
            int t = d.getType();
            if (t == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER && speakerDevice == null) speakerDevice = d;
            else if (t == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE && earpiece == null) earpiece = d;
            else if (isHeadsetType(t) && (headsetDevice == null || isBluetooth(t))) headsetDevice = d;
        }
        if (onSpeaker) return speakerDevice;
        if (headsetDevice != null) return headsetDevice;
        return earpiece != null ? earpiece : speakerDevice; // tablets have no earpiece
    }

    /** Returns where the sound now plays: speaker, earpiece, bluetooth or headset. */
    static synchronized String route(Activity activity, boolean onSpeaker) {
        speaker = onSpeaker;
        apply(activity);
        String where = where(activity);
        proximity(activity, active && "earpiece".equals(where) && !video);
        return where;
    }

    static String where(Context ctx) {
        if (speaker) return "speaker";
        String h = headset(ctx);
        return h != null ? h : "earpiece";
    }

    private static void apply(Context ctx) {
        AudioManager am = am(ctx);
        if (am.getMode() != AudioManager.MODE_IN_COMMUNICATION) am.setMode(AudioManager.MODE_IN_COMMUNICATION);
        if (Build.VERSION.SDK_INT >= 31) {
            AudioDeviceInfo pick = wanted(am, speaker);
            if (pick != null) {
                AudioDeviceInfo now = am.getCommunicationDevice();
                if (now == null || now.getId() != pick.getId()) am.setCommunicationDevice(pick);
            }
        } else {
            if (am.isSpeakerphoneOn() != speaker) am.setSpeakerphoneOn(speaker);
            boolean bt = !speaker && "bluetooth".equals(headset(ctx));
            try {
                if (bt && !am.isBluetoothScoOn()) {
                    am.startBluetoothSco();
                    am.setBluetoothScoOn(true);
                } else if (!bt && am.isBluetoothScoOn()) {
                    am.setBluetoothScoOn(false);
                    am.stopBluetoothSco();
                }
            } catch (Exception ignored) {}
        }
    }

    // Every second during a call: put the sound back where the person chose if something moved it.
    private static final Runnable watchdog = new Runnable() {
        @Override
        public void run() {
            if (!active || host == null) return;
            try {
                synchronized (CallAudio.class) {
                    apply(host);
                }
            } catch (Exception ignored) {}
            main.postDelayed(this, 1000);
        }
    };

    private static void watchDevices(AudioManager am) {
        if (deviceWatch != null) return;
        deviceWatch = new AudioDeviceCallback() {
            private boolean primed = false;

            @Override
            public void onAudioDevicesAdded(AudioDeviceInfo[] added) {
                // The first call lists what's already there; only later additions are new.
                if (!primed) {
                    primed = true;
                    return;
                }
                boolean headsetCame = false;
                for (AudioDeviceInfo d : added) if (d.isSink() && (isHeadsetType(d.getType()) || d.getType() == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP)) headsetCame = true;
                if (headsetCame) changed(false);
            }

            @Override
            public void onAudioDevicesRemoved(AudioDeviceInfo[] removed) {
                boolean headsetWent = false;
                for (AudioDeviceInfo d : removed) if (d.isSink() && (isHeadsetType(d.getType()) || d.getType() == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP)) headsetWent = true;
                // Unplugged: a video call goes back on the speaker, a voice call to the earpiece.
                if (headsetWent) changed(video);
            }
        };
        am.registerAudioDeviceCallback(deviceWatch, main);
    }

    private static void changed(boolean onSpeaker) {
        Activity a = host;
        if (!active || a == null) return;
        // Bluetooth needs a moment before it's offered for calls.
        main.postDelayed(() -> {
            if (!active) return;
            String where = route(a, onSpeaker);
            RouteListener l = listener;
            if (l != null) l.changed(where, speaker);
        }, 600);
    }

    private static void requestFocus(AudioManager am) {
        AudioAttributes attrs = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build();
        if (Build.VERSION.SDK_INT >= 26) {
            focus = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                .setAudioAttributes(attrs)
                .setOnAudioFocusChangeListener(change -> {})
                .build();
            am.requestAudioFocus(focus);
        } else {
            am.requestAudioFocus(null, AudioManager.STREAM_VOICE_CALL, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT);
        }
    }

    static void videoChanged(Activity activity, boolean withVideo) {
        video = withVideo;
        if (active) proximity(activity, "earpiece".equals(where(activity)) && !video);
    }

    static synchronized void stop(Activity activity) {
        if (!active) return;
        active = false;
        main.removeCallbacks(watchdog);
        AudioManager am = am(activity);
        if (deviceWatch != null) {
            am.unregisterAudioDeviceCallback(deviceWatch);
            deviceWatch = null;
        }
        if (Build.VERSION.SDK_INT >= 31) am.clearCommunicationDevice();
        else {
            am.setSpeakerphoneOn(false);
            if (am.isBluetoothScoOn()) {
                am.setBluetoothScoOn(false);
                am.stopBluetoothSco();
            }
        }
        am.setMode(AudioManager.MODE_NORMAL);
        if (Build.VERSION.SDK_INT >= 26 && focus != null) am.abandonAudioFocusRequest(focus);
        else am.abandonAudioFocus(null);
        focus = null;
        speaker = false;
        proximity(activity, false);
        activity.runOnUiThread(() -> {
            activity.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            activity.setVolumeControlStream(AudioManager.USE_DEFAULT_STREAM_TYPE);
        });
    }

    // The screen turns off while the phone is against your ear, so your cheek can't press buttons.
    private static synchronized void proximity(Context ctx, boolean on) {
        PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
        if (on) {
            if (proximity == null && pm.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) {
                proximity = pm.newWakeLock(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, "lyrchat:call");
            }
            if (proximity != null && !proximity.isHeld()) proximity.acquire(4 * 60 * 60 * 1000L);
        } else if (proximity != null && proximity.isHeld()) {
            proximity.release(PowerManager.RELEASE_FLAG_WAIT_FOR_NO_PROXIMITY);
        }
    }
}
