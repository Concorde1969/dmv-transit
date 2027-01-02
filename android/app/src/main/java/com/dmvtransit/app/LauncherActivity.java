/*
 * Copyright 2020 Google Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
package com.dmvtransit.app;

import android.Manifest;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;

import com.google.androidbrowserhelper.trusted.LauncherActivityMetadata;
import com.google.androidbrowserhelper.trusted.SessionStore;
import com.google.androidbrowserhelper.trusted.SharedPreferencesTokenStore;
import com.google.androidbrowserhelper.trusted.TwaLauncher;



public class LauncherActivity
        extends com.google.androidbrowserhelper.trusted.LauncherActivity {
    

    

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // Setting an orientation crashes the app due to the transparent background on Android 8.0
        // Oreo and below. We only set the orientation on Oreo and above. This only affects the
        // splash screen and Chrome will still respect the orientation.
        // See https://github.com/GoogleChromeLabs/bubblewrap/issues/496 for details.
        if (Build.VERSION.SDK_INT > Build.VERSION_CODES.O) {
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
        } else {
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
        }
        if (askingForLocation) {
            getSharedPreferences("dmvtransit", MODE_PRIVATE).edit()
                    .putBoolean("asked_location", true).apply();
            requestPermissions(new String[] {Manifest.permission.ACCESS_FINE_LOCATION,
                    Manifest.permission.ACCESS_COARSE_LOCATION}, LOCATION_REQUEST);
        }
    }

    private static final String CHROME = "com.android.chrome";
    private static final int LOCATION_REQUEST = 1;
    private boolean askingForLocation;

    /**
     * Asks for location once, at first launch, before opening the site: Chrome can't ask
     * through the app later (Android blocks the app's prompt while Chrome is on screen;
     * see LocationPermissionCheck). After that, Android's settings decide.
     */
    @Override
    protected boolean shouldLaunchImmediately() {
        SharedPreferences prefs = getSharedPreferences("dmvtransit", MODE_PRIVATE);
        askingForLocation = !prefs.getBoolean("asked_location", false)
                && !LocationPermissionCheck.isGranted(this);
        return !askingForLocation;
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode == LOCATION_REQUEST) {
            launchTwa();
        }
    }

    /**
     * Opens the app in Chrome when it is installed. Samsung Internet (the default browser on
     * Galaxy phones) darkens web pages itself in dark mode and leaves the map light, so the
     * app would look broken there. Without Chrome, the phone's default browser is used.
     */
    @Override
    protected TwaLauncher createTwaLauncher() {
        LauncherActivityMetadata metadata = getMetadata();
        String browser = metadata.launchingBrowser;
        if (browser == null && isEnabled(CHROME)) {
            browser = CHROME;
        }
        return new TwaLauncher(this, browser, SessionStore.makeSessionId(getTaskId()),
                new SharedPreferencesTokenStore(this), metadata.launchingBrowserToken);
    }

    private boolean isEnabled(String packageName) {
        try {
            return getPackageManager().getApplicationInfo(packageName, 0).enabled;
        } catch (PackageManager.NameNotFoundException e) {
            return false;
        }
    }

    @Override
    protected Uri getLaunchingUrl() {
        // Get the original launch Url.
        Uri uri = super.getLaunchingUrl();

        

        return uri;
    }
}
