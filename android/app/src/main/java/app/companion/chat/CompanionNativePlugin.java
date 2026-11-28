package app.companion.chat;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;

import androidx.core.app.NotificationCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * 原生能力：常驻通知 / 消息提醒 / 电池白名单。
 *
 * 网页层通过 window.CompanionNative 调（bridge.ts 里挂的），
 * 不注册成 Capacitor 的 JS 代理是因为这边只有三四个方法，走代理反而多一层异步。
 * 但插件必须注册进 BridgeActivity，Capacitor 只认 @PluginMethod。
 */
@CapacitorPlugin(name = "CompanionNative")
public class CompanionNativePlugin extends Plugin {
    public static final String MSG_CHANNEL_ID = "companion-messages";
    private static int noticeSeq = 5000;

    @PluginMethod
    public void keepAlive(PluginCall call) {
        boolean on = call.getBoolean("enabled", Boolean.TRUE);
        if (on) KeepAliveService.start(getContext());
        else KeepAliveService.stop(getContext());
        JSObject r = new JSObject();
        r.put("running", on);
        call.resolve(r);
    }

    @PluginMethod
    public void notifyMessage(PluginCall call) {
        String title = call.getString("title", "Companion");
        String body = call.getString("body", "");
        Context ctx = getContext();
        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) {
            call.reject("没有通知服务");
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel c = new NotificationChannel(MSG_CHANNEL_ID, "新消息", NotificationManager.IMPORTANCE_HIGH);
            c.setDescription("她发来的消息");
            c.enableVibration(true);
            nm.createNotificationChannel(c);
        }

        PendingIntent pi = PendingIntent.getActivity(
                ctx,
                0,
                new Intent(ctx, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification n = new NotificationCompat.Builder(ctx, MSG_CHANNEL_ID)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setSmallIcon(R.drawable.ic_notify)
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setContentIntent(pi)
                .build();

        try {
            nm.notify(noticeSeq++, n);
            call.resolve();
        } catch (SecurityException e) {
            call.reject("没有通知权限");
        }
    }

    /** 电池优化状态：没被豁免的话，息屏后定时器会被 Doze 掐断 */
    @PluginMethod
    public void batteryStatus(PluginCall call) {
        Context ctx = getContext();
        PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
        JSObject r = new JSObject();
        r.put("ignoring", pm != null && pm.isIgnoringBatteryOptimizations(ctx.getPackageName()));
        r.put("sdk", Build.VERSION.SDK_INT);
        call.resolve(r);
    }

    @PluginMethod
    public void requestIgnoreBattery(PluginCall call) {
        Context ctx = getContext();
        try {
            Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
            i.setData(Uri.parse("package:" + ctx.getPackageName()));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(i);
            call.resolve();
        } catch (Exception e) {
            // 有些 ROM 没这个页面，退回系统设置里的电池优化列表
            try {
                Intent i = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(i);
                call.resolve();
            } catch (Exception e2) {
                call.reject("打不开电池优化设置：" + e2.getMessage());
            }
        }
    }

    @PluginMethod
    public void appInfo(PluginCall call) {
        JSObject r = new JSObject();
        r.put("packageName", getContext().getPackageName());
        r.put("sdk", Build.VERSION.SDK_INT);
        r.put("model", Build.MODEL);
        call.resolve(r);
    }
}
