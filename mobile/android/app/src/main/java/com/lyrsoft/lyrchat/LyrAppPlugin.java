package com.lyrsoft.lyrchat;

import android.Manifest;
import android.database.Cursor;
import android.provider.ContactsContract;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Tells lyrsoft.com/chat/ about this build. Push notifications need Firebase, which is only set up
 * when the app was built with android/app/google-services.json (the google-services Gradle plugin then
 * adds the google_app_id string). Without it, registering for push would crash the app, so Lyr Chat
 * checks first and rings only while it's open.
 *
 * Calls: callStart / callSpeaker / callVideo / callEnd route the call's sound (CallAudio) and keep the
 * call alive in the background (OngoingCallService). "Hang up" on that notification fires "hangup".
 *
 * Contacts: readContacts asks for READ_CONTACTS once and returns the whole address book as
 * { contacts: [{ name: [], tel: [], email: [], address: [{ addressLine: [] }] }] }, the same shape as the
 * web Contact Picker, so Lyr Chat's import treats both alike.
 */
@CapacitorPlugin(name = "LyrApp", permissions = { @Permission(alias = "contacts", strings = { Manifest.permission.READ_CONTACTS }) })
public class LyrAppPlugin extends Plugin {
    private static LyrAppPlugin instance;

    @Override
    public void load() {
        instance = this;
        // A headset came or went mid-call: the call screen updates its Speaker button.
        CallAudio.listener = (route, speaker) -> {
            JSObject data = new JSObject();
            data.put("route", route);
            data.put("speaker", speaker);
            notifyListeners("audioRoute", data);
        };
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
        result.put("nativeSounds", true);
        result.put("contacts", true);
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

    /** The call's volume: { level: 0..1 } sets it; returns { level }. */
    @PluginMethod
    public void callVolume(PluginCall call) {
        Double level = call.getDouble("level");
        JSObject result = new JSObject();
        result.put("level", CallAudio.volume(getContext(), level == null ? -1f : level.floatValue()));
        call.resolve(result);
    }

    /** A ringtone or message tone at the phone's ring or notification volume: { kind, name, volume }. */
    @PluginMethod
    public void playSound(PluginCall call) {
        String name = call.getString("name", "");
        if (!name.matches("(ring|tone)_[a-z]+")) {
            call.reject("Unknown sound");
            return;
        }
        Double volume = call.getDouble("volume");
        SoundPlayer.play(getActivity(), call.getString("kind", "tone"), name, volume == null ? 1f : volume.floatValue());
        call.resolve();
    }

    @PluginMethod
    public void stopSound(PluginCall call) {
        SoundPlayer.stop(getActivity());
        SoundPlayer.ringback(getActivity(), false, false);
        call.resolve();
    }

    /** The caller hears "ringing" in the call's own earpiece or speaker: { on, video }. */
    @PluginMethod
    public void ringback(PluginCall call) {
        SoundPlayer.ringback(getActivity(), Boolean.TRUE.equals(call.getBoolean("on", false)), Boolean.TRUE.equals(call.getBoolean("video", false)));
        call.resolve();
    }

    @PluginMethod
    public void callEnd(PluginCall call) {
        SoundPlayer.ringback(getActivity(), false, false);
        CallAudio.stop(getActivity());
        OngoingCallService.stop(getContext());
        call.resolve();
    }

    @PluginMethod
    public void readContacts(PluginCall call) {
        if (getPermissionState("contacts") != PermissionState.GRANTED) {
            requestPermissionForAlias("contacts", call, "contactsPermission");
            return;
        }
        new Thread(() -> readAllContacts(call)).start();
    }

    @PermissionCallback
    private void contactsPermission(PluginCall call) {
        if (getPermissionState("contacts") == PermissionState.GRANTED) new Thread(() -> readAllContacts(call)).start();
        else call.reject("Contacts permission denied");
    }

    private static void add(JSObject entry, String key, Object value) {
        try {
            if (!entry.has(key)) entry.put(key, new JSArray());
            entry.getJSONArray(key).put(value);
        } catch (org.json.JSONException ignored) {
        }
    }

    private void readAllContacts(PluginCall call) {
        String[] mimes = {
            ContactsContract.CommonDataKinds.Phone.CONTENT_ITEM_TYPE,
            ContactsContract.CommonDataKinds.Email.CONTENT_ITEM_TYPE,
            ContactsContract.CommonDataKinds.StructuredPostal.CONTENT_ITEM_TYPE,
            ContactsContract.CommonDataKinds.StructuredName.CONTENT_ITEM_TYPE,
        };
        String[] projection = { ContactsContract.Data.CONTACT_ID, ContactsContract.Data.DISPLAY_NAME, ContactsContract.Data.MIMETYPE, ContactsContract.Data.DATA1 };
        Map<Long, JSObject> byId = new LinkedHashMap<>();
        try (Cursor c = getContext().getContentResolver().query(ContactsContract.Data.CONTENT_URI, projection,
                ContactsContract.Data.MIMETYPE + " IN (?,?,?,?)", mimes, ContactsContract.Data.DISPLAY_NAME + " ASC")) {
            if (c != null) {
                while (c.moveToNext()) {
                    long id = c.getLong(0);
                    String name = c.getString(1);
                    String mime = c.getString(2);
                    String value = c.getString(3);
                    JSObject entry = byId.get(id);
                    if (entry == null) {
                        entry = new JSObject();
                        if (name != null && !name.trim().isEmpty()) add(entry, "name", name.trim());
                        byId.put(id, entry);
                    }
                    if (value == null || value.trim().isEmpty()) continue;
                    value = value.trim();
                    if (mime.equals(mimes[0])) add(entry, "tel", value);
                    else if (mime.equals(mimes[1])) add(entry, "email", value);
                    else if (mime.equals(mimes[2])) {
                        JSObject address = new JSObject();
                        JSArray lines = new JSArray();
                        lines.put(value.replace('\n', ' '));
                        address.put("addressLine", lines);
                        add(entry, "address", address);
                    }
                }
            }
        } catch (Exception e) {
            call.reject("Couldn't read your contacts: " + e.getMessage());
            return;
        }
        JSArray list = new JSArray();
        for (JSObject entry : byId.values()) if (entry.has("tel") || entry.has("email")) list.put(entry);
        JSObject result = new JSObject();
        result.put("contacts", list);
        call.resolve(result);
    }

    @Override
    protected void handleOnDestroy() {
        SoundPlayer.stop(getActivity());
        SoundPlayer.ringback(getActivity(), false, false);
        CallAudio.stop(getActivity());
        OngoingCallService.stop(getContext());
    }
}
