package com.lyrsoft.lyrchat;

import android.app.Activity;
import android.content.Context;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.os.Build;
import android.os.PowerManager;
import android.view.WindowManager;
import java.util.List;

/**
 * Sound for calls in the app, like a phone call: the WebView's call audio goes to the earpiece, the
 * loudspeaker, or a Bluetooth or wired headset when one is connected. Voice calls start on the
 * earpiece (and the screen goes dark when the phone is held to your ear); video calls start on the
 * loudspeaker. Lyr Chat's Speaker button switches between them (LyrAppPlugin.callAudio).
 */
final class CallAudio {
    private static PowerManager.WakeLock proximity;
    static boolean active = false;
    static boolean speaker = false;
    static boolean video = false;

    private CallAudio() {}

    static AudioManager am(Context ctx) {
        return (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
    }

    /** A headset is plugged in or paired: calls go there unless Speaker is on. */
    static String headset(Context ctx) {
        AudioDeviceInfo[] devices = am(ctx).getDevices(AudioManager.GET_DEVICES_OUTPUTS);
        String found = null;
        for (AudioDeviceInfo d : devices) {
            int t = d.getType();
            if (t == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || (Build.VERSION.SDK_INT >= 31 && t == AudioDeviceInfo.TYPE_BLE_HEADSET)) return "bluetooth";
            if (t == AudioDeviceInfo.TYPE_WIRED_HEADSET || t == AudioDeviceInfo.TYPE_WIRED_HEADPHONES || t == AudioDeviceInfo.TYPE_USB_HEADSET) found = "headset";
        }
        return found;
    }

    static void start(Activity activity, boolean withVideo, boolean onSpeaker) {
        active = true;
        video = withVideo;
        AudioManager am = am(activity);
        am.setMode(AudioManager.MODE_IN_COMMUNICATION);
        route(activity, onSpeaker);
        // The volume keys now change the call's volume (not media), like a phone call.
        activity.runOnUiThread(() -> {
            activity.getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            activity.setVolumeControlStream(AudioManager.STREAM_VOICE_CALL);
        });
    }

    /** The call's volume as 0..1; level >= 0 sets it first (the in-call slider). */
    static float volume(Context ctx, float level) {
        AudioManager am = am(ctx);
        int max = am.getStreamMaxVolume(AudioManager.STREAM_VOICE_CALL);
        int min = android.os.Build.VERSION.SDK_INT >= 28 ? am.getStreamMinVolume(AudioManager.STREAM_VOICE_CALL) : 1;
        if (level >= 0) {
            int v = Math.max(min, Math.min(max, Math.round(level * max)));
            try {
                am.setStreamVolume(AudioManager.STREAM_VOICE_CALL, v, 0);
            } catch (SecurityException ignored) {}
        }
        return max == 0 ? 1f : am.getStreamVolume(AudioManager.STREAM_VOICE_CALL) / (float) max;
    }

    /** Returns where the sound now plays: speaker, earpiece, bluetooth or headset. */
    static String route(Activity activity, boolean onSpeaker) {
        speaker = onSpeaker;
        AudioManager am = am(activity);
        String headset = headset(activity);
        String where;
        if (Build.VERSION.SDK_INT >= 31) {
            List<AudioDeviceInfo> devices = am.getAvailableCommunicationDevices();
            AudioDeviceInfo pick = null;
            for (AudioDeviceInfo d : devices) {
                int t = d.getType();
                boolean wanted = onSpeaker
                    ? t == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
                    : headset != null
                        ? (t == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || t == AudioDeviceInfo.TYPE_BLE_HEADSET || t == AudioDeviceInfo.TYPE_WIRED_HEADSET || t == AudioDeviceInfo.TYPE_WIRED_HEADPHONES || t == AudioDeviceInfo.TYPE_USB_HEADSET)
                        : t == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE;
                if (wanted) {
                    pick = d;
                    break;
                }
            }
            if (pick != null) am.setCommunicationDevice(pick);
            else am.clearCommunicationDevice();
        } else {
            am.setSpeakerphoneOn(onSpeaker);
            if (!onSpeaker && "bluetooth".equals(headset)) {
                try {
                    am.startBluetoothSco();
                    am.setBluetoothScoOn(true);
                } catch (Exception ignored) {}
            } else if (am.isBluetoothScoOn()) {
                am.setBluetoothScoOn(false);
                am.stopBluetoothSco();
            }
        }
        where = onSpeaker ? "speaker" : headset != null ? headset : "earpiece";
        proximity(activity, active && "earpiece".equals(where) && !video);
        return where;
    }

    static void videoChanged(Activity activity, boolean withVideo) {
        video = withVideo;
        if (active) proximity(activity, !speaker && headset(activity) == null && !video);
    }

    static void stop(Activity activity) {
        if (!active) return;
        active = false;
        AudioManager am = am(activity);
        if (Build.VERSION.SDK_INT >= 31) am.clearCommunicationDevice();
        else {
            am.setSpeakerphoneOn(false);
            if (am.isBluetoothScoOn()) {
                am.setBluetoothScoOn(false);
                am.stopBluetoothSco();
            }
        }
        am.setMode(AudioManager.MODE_NORMAL);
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
