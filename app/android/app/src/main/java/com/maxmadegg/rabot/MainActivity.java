package com.maxmadegg.rabot;

import android.Manifest;
import android.app.Activity;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothSocket;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Rabot for Android: shows the shared web UI (assets = ../../web) and gives it
 * classic Bluetooth serial (SPP) through window.AndroidBT. Data and status go
 * back to the page through window.rabotNative.data(text) / .status(state, msg).
 */
public class MainActivity extends Activity {
  private static final UUID SPP = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");

  private WebView web;
  private BluetoothAdapter adapter;
  private volatile BluetoothSocket socket;
  private volatile OutputStream out;
  private final ExecutorService writer = Executors.newSingleThreadExecutor();

  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

    BluetoothManager bm = getSystemService(BluetoothManager.class);
    adapter = bm != null ? bm.getAdapter() : null;

    if (Build.VERSION.SDK_INT >= 31
        && checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED) {
      requestPermissions(new String[]{Manifest.permission.BLUETOOTH_CONNECT}, 1);
    }

    web = new WebView(this);
    WebSettings ws = web.getSettings();
    ws.setJavaScriptEnabled(true);
    ws.setDomStorageEnabled(true);
    web.setBackgroundColor(0xFF111418);
    web.addJavascriptInterface(new Bridge(), "AndroidBT");
    setContentView(web);
    web.loadUrl("file:///android_asset/index.html");
  }

  private void js(String fn, String... args) {
    StringBuilder sb = new StringBuilder("window.rabotNative && rabotNative.").append(fn).append("(");
    for (int i = 0; i < args.length; i++) {
      if (i > 0) sb.append(",");
      sb.append(JSONObject.quote(args[i]));
    }
    sb.append(")");
    String code = sb.toString();
    web.post(() -> web.evaluateJavascript(code, null));
  }

  private void closeSocket() {
    try { if (socket != null) socket.close(); } catch (Exception ignored) {}
    socket = null;
    out = null;
  }

  class Bridge {
    @JavascriptInterface
    public String paired() {
      JSONArray arr = new JSONArray();
      try {
        if (adapter != null) {
          for (BluetoothDevice d : adapter.getBondedDevices()) {
            JSONObject o = new JSONObject();
            o.put("id", d.getAddress());
            o.put("name", d.getName() != null ? d.getName() : d.getAddress());
            o.put("sub", d.getAddress());
            arr.put(o);
          }
        }
      } catch (SecurityException e) {
        js("status", "off", "Bluetooth permission needed — allow it and try again");
        runOnUiThread(() -> {
          if (Build.VERSION.SDK_INT >= 31)
            requestPermissions(new String[]{Manifest.permission.BLUETOOTH_CONNECT}, 1);
        });
      } catch (Exception ignored) {}
      return arr.toString();
    }

    @JavascriptInterface
    public void connect(String address) {
      new Thread(() -> {
        closeSocket();
        boolean wasConnected = false;
        try {
          if (adapter == null || !adapter.isEnabled()) throw new Exception("Bluetooth is off");
          BluetoothDevice dev = adapter.getRemoteDevice(address);
          BluetoothSocket s;
          try {
            s = dev.createRfcommSocketToServiceRecord(SPP);
            s.connect();
          } catch (Exception first) {                // some phones need the insecure one
            s = dev.createInsecureRfcommSocketToServiceRecord(SPP);
            s.connect();
          }
          socket = s;
          out = s.getOutputStream();
          wasConnected = true;
          js("status", "on", "connected to " + (dev.getName() != null ? dev.getName() : address));
          InputStream in = s.getInputStream();
          byte[] buf = new byte[1024];
          int n;
          while ((n = in.read(buf)) > 0) js("data", new String(buf, 0, n, StandardCharsets.UTF_8));
          js("status", "off", "connection closed");
        } catch (SecurityException e) {
          js("status", "off", "Bluetooth permission needed");
        } catch (Exception e) {
          js("status", "off", wasConnected ? "connection lost" : "failed: " + e.getMessage());
        } finally {
          closeSocket();
        }
      }).start();
    }

    @JavascriptInterface
    public void send(String text) {
      final OutputStream o = out;
      if (o == null) return;
      writer.execute(() -> {
        try { o.write(text.getBytes(StandardCharsets.UTF_8)); o.flush(); } catch (Exception ignored) {}
      });
    }

    @JavascriptInterface
    public void close() {
      closeSocket();
      js("status", "off", "not connected");
    }
  }

  @Override
  protected void onDestroy() {
    closeSocket();
    writer.shutdownNow();
    super.onDestroy();
  }
}
