package com.lyrsoft.lyrchat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Tells lyrsoft.com/chat/ about this build. Push notifications need Firebase, which is only set up
 * when the app was built with android/app/google-services.json (the google-services Gradle plugin then
 * adds the google_app_id string). Without it, registering for push would crash the app, so Lyr Chat
 * checks first and rings only while it's open.
 *
 * Calls: callStart / callSpeaker / callVideo / callEnd route the call's sound (CallAudio) and keep the
 * call alive in the background (OngoingCallService). "Hang up" on that notification fires "hangup".
 */
@CapacitorPlugin(name = "LyrApp")
public class LyrAppPlugin extends Plugin {
    private static LyrAppPlugin instance;

    @Override
    public void load() {
        instance = this;
    }

    static void hangup() {
        LyrAppPlugin p = instance;
        if (p != null) p.notifyListeners("hangup", new JSObject(), true);
    }

    @PluginMethod
    public void info(PluginCall call) {
        int id = getContext().getResources().getIdentifier("google_app_id", "string", getContext().getPackageName());
        JSObject result = new JSObject();
        result.put("firebase", id != 0);
        result.put("version", BuildConfig.VERSION_NAME);
        result.put("sounds", true);
        result.put("callAudio", true);
        call.resolve(result);
    }

    /** The ringtone and message tone picked in Lyr Chat's Settings, for notifications while it's closed. */
    @PluginMethod
    public void setSounds(PluginCall call) {
        LyrNotifications.prefs(getContext()).edit()
            .putString("ring", LyrNotifications.pick(call.getString("ring"), LyrNotifications.RINGTONES))
            .putString("tone", LyrNotifications.pick(call.getString("tone"), LyrNotifications.TONES))
            .apply();
        call.resolve();
    }

    private void routeResult(PluginCall call, String where) {
        JSObject result = new JSObject();
        result.put("route", where);
        result.put("speaker", CallAudio.speaker);
        call.resolve(result);
    }

    /** A call started: { video, speaker, title }. */
    @PluginMethod
    public void callStart(PluginCall call) {
        boolean video = Boolean.TRUE.equals(call.getBoolean("video", false));
        boolean speaker = Boolean.TRUE.equals(call.getBoolean("speaker", video));
        CallAudio.start(getActivity(), video, speaker);
        OngoingCallService.start(getContext(), call.getString("title", "Lyr Chat"), video);
        routeResult(call, CallAudio.route(getActivity(), speaker));
    }

    @PluginMethod
    public void callSpeaker(PluginCall call) {
        routeResult(call, CallAudio.route(getActivity(), Boolean.TRUE.equals(call.getBoolean("on", false))));
    }

    /** The camera went on or off: the notification's type and the ear sensor follow it. */
    @PluginMethod
    public void callVideo(PluginCall call) {
        boolean video = Boolean.TRUE.equals(call.getBoolean("on", false));
        CallAudio.videoChanged(getActivity(), video);
        if (CallAudio.active) OngoingCallService.start(getContext(), call.getString("title", "Lyr Chat"), video);
        call.resolve();
    }

    @PluginMethod
    public void callEnd(PluginCall call) {
        CallAudio.stop(getActivity());
        OngoingCallService.stop(getContext());
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        CallAudio.stop(getActivity());
        OngoingCallService.stop(getContext());
    }
}
