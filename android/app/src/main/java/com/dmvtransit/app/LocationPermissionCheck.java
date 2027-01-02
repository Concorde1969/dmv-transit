package com.dmvtransit.app;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.os.RemoteException;

import androidx.browser.trusted.TrustedWebActivityCallbackRemote;

import com.google.androidbrowserhelper.trusted.ExtraCommandHandler;

/**
 * Answers Chrome's "does the app have location permission?" straight from Android's
 * settings. The location library always opens a small screen to ask, and Android 14 and
 * later block that, because Chrome (not this app) is on screen, so "Use my location"
 * never got an answer. The app asks for the permission itself at first launch
 * (LauncherActivity), when it is allowed to.
 */
public class LocationPermissionCheck implements ExtraCommandHandler {
    private static final String CHECK = "checkAndroidLocationPermission";

    @Override
    public Bundle handleExtraCommand(Context context, String commandName, Bundle args,
            TrustedWebActivityCallbackRemote callback) {
        Bundle result = new Bundle();
        result.putBoolean(EXTRA_COMMAND_SUCCESS, false);
        if (!CHECK.equals(commandName) || callback == null) {
            return result;   // everything else goes to the location library
        }
        Bundle answer = new Bundle();
        answer.putBoolean("locationPermissionResult", isGranted(context));
        try {
            callback.runExtraCallback(CHECK, answer);
        } catch (RemoteException e) {
            return result;
        }
        result.putBoolean(EXTRA_COMMAND_SUCCESS, true);
        return result;
    }

    static boolean isGranted(Context context) {
        return context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)
                == PackageManager.PERMISSION_GRANTED
                || context.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
    }
}
