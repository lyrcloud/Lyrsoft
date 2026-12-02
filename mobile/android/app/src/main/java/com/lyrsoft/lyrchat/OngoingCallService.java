package com.lyrsoft.lyrchat;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

/**
 * Keeps a call going while Lyr Chat is in the background, like WhatsApp's "Ongoing call" notification.
 * Android stops the microphone and camera of apps in the background unless a foreground service of
 * that type is running, which cut the other person off whenever you switched apps or locked the phone.
 * Tapping the notification returns to the call; "Hang up" ends it (LyrAppPlugin tells the page).
 */
public class OngoingCallService extends Service {
    static final String CHANNEL = "ongoing_call";
    static final String ACTION_HANGUP = "com.lyrsoft.lyrchat.HANGUP";
    static final int ID = 7;

    static void start(Context ctx, String title, boolean video) {
        Intent i = new Intent(ctx, OngoingCallService.class).putExtra("title", title).putExtra("video", video);
        try {
            ContextCompat.startForegroundService(ctx, i);
        } catch (Exception ignored) {
            // Not allowed right now (the app is already in the background): the call still works while open.
        }
    }

    static void stop(Context ctx) {
        ctx.stopService(new Intent(ctx, OngoingCallService.class));
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_HANGUP.equals(intent.getAction())) {
            LyrAppPlugin.hangup();
            stopSelf();
            return START_NOT_STICKY;
        }
        String title = intent != null && intent.getStringExtra("title") != null ? intent.getStringExtra("title") : "Lyr Chat";
        boolean video = intent != null && intent.getBooleanExtra("video", false);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel c = new NotificationChannel(CHANNEL, "Ongoing calls", NotificationManager.IMPORTANCE_LOW);
            c.setDescription("Shown while you’re in a call");
            c.setSound(null, null);
            c.setShowBadge(false);
            getSystemService(NotificationManager.class).createNotificationChannel(c);
        }
        int pi = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        PendingIntent open = PendingIntent.getActivity(this, 70, new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT), pi);
        PendingIntent hangup = PendingIntent.getService(this, 71, new Intent(this, OngoingCallService.class).setAction(ACTION_HANGUP), pi);
        Notification n = new NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_lyrchat)
            .setContentTitle(title)
            .setContentText(video ? "Ongoing video call · Tap to return" : "Ongoing voice call · Tap to return")
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setOngoing(true)
            .setUsesChronometer(true)
            .setWhen(System.currentTimeMillis())
            .setContentIntent(open)
            .addAction(0, "Hang up", hangup)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build();
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                int type = 0;
                if (granted(Manifest.permission.RECORD_AUDIO)) type |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
                if (video && granted(Manifest.permission.CAMERA)) type |= ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA;
                if (type == 0) {
                    stopSelf();
                    return START_NOT_STICKY;
                }
                startForeground(ID, n, type);
            } else {
                startForeground(ID, n);
            }
        } catch (Exception e) {
            stopSelf();
        }
        return START_NOT_STICKY;
    }

    private boolean granted(String permission) {
        return ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED;
    }

    // Swiping the app away ends the call's notification too.
    @Override
    public void onTaskRemoved(Intent rootIntent) {
        LyrAppPlugin.hangup();
        stopSelf();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
