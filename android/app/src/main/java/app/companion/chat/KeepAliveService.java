package app.companion.chat;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;

/**
 * 常驻前台服务：只为了让进程别被系统回收。
 *
 * 后端（Hono + sql.js）跑在 WebView 的主线程里，进程一死，定时器、主动消息、
 * 聊天记录的内存页就全没了 —— 表现就是「切出去十分钟再回来，她一句话没说过」。
 * 所以这里挂一个低优先级的常驻通知，把进程钉在 oom_adj 的可见区间。
 *
 * 通知本身不显眼：优先级 LOW、不响不震、关掉声音，只在通知栏留一行「在陪着你」。
 */
public class KeepAliveService extends Service {
    public static final String CHANNEL_ID = "companion-keepalive";
    public static final int NOTICE_ID = 4101;

    public static void start(Context ctx) {
        Intent i = new Intent(ctx, KeepAliveService.class);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ctx.startForegroundService(i);
            } else {
                ctx.startService(i);
            }
        } catch (Exception e) {
            // Android 12+ 在后台启动前台服务会抛 ForegroundServiceStartNotAllowedException，
            // 这时候应用通常已经在前台，下一次 onResume 会再叫一次，不用管。
        }
    }

    public static void stop(Context ctx) {
        try {
            ctx.stopService(new Intent(ctx, KeepAliveService.class));
        } catch (Exception ignored) {
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel(this);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        Notification n = buildNotice(this);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTICE_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        } else {
            startForeground(NOTICE_ID, n);
        }
        // 被系统杀掉后自动重建，别等用户手动点开
        return START_STICKY;
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    static void createChannel(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (nm == null) return;
        NotificationChannel c = new NotificationChannel(CHANNEL_ID, "常驻运行", NotificationManager.IMPORTANCE_LOW);
        c.setDescription("保持她在线，随时能收到消息");
        c.setShowBadge(false);
        c.enableVibration(false);
        c.setSound(null, null);
        nm.createNotificationChannel(c);
    }

    static Notification buildNotice(Context ctx) {
        PendingIntent pi = PendingIntent.getActivity(
                ctx,
                0,
                new Intent(ctx, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        return new NotificationCompat.Builder(ctx, CHANNEL_ID)
                .setContentTitle("Companion")
                .setContentText("在陪着你")
                .setSmallIcon(R.drawable.ic_notify)
                .setOngoing(true)
                .setSilent(true)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setContentIntent(pi)
                .setShowWhen(false)
                .build();
    }
}
