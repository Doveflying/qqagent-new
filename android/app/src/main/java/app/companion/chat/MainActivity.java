package app.companion.chat;

import android.Manifest;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private static final int REQ_BOOT = 7001;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(CompanionNativePlugin.class);
        super.onCreate(savedInstanceState);
        askPermissions();
        KeepAliveService.start(this);
    }

    @Override
    public void onResume() {
        super.onResume();
        // 从后台回来补一次：前台服务有时会在系统清理里被掐掉
        KeepAliveService.start(this);
    }

    /** 通知（Android 13+ 要用户点头）和麦克风（录语音条用）在首启时一起要，别等用户点到按钮才弹 */
    private void askPermissions() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return;
        java.util.List<String> need = new java.util.ArrayList<>();
        need.add(Manifest.permission.RECORD_AUDIO);
        need.add(Manifest.permission.MODIFY_AUDIO_SETTINGS);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            need.add(Manifest.permission.POST_NOTIFICATIONS);
        }
        java.util.List<String> todo = new java.util.ArrayList<>();
        for (String p : need) {
            if (ContextCompat.checkSelfPermission(this, p) != PackageManager.PERMISSION_GRANTED) todo.add(p);
        }
        if (todo.isEmpty()) return;
        ActivityCompat.requestPermissions(this, todo.toArray(new String[0]), REQ_BOOT);
    }
}
