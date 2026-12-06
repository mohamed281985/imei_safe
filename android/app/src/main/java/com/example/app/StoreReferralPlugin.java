package com.imeisafe.app;

import android.content.Context;
import com.android.installreferrer.api.InstallReferrerClient;
import com.android.installreferrer.api.InstallReferrerStateListener;
import com.android.installreferrer.api.ReferrerDetails;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.JSObject;

@CapacitorPlugin(name = "StoreReferral")
public class StoreReferralPlugin extends Plugin {
    private InstallReferrerClient referrerClient;

    @PluginMethod
    public void getInstallReferrer(PluginCall call) {
        Context context = getContext();
        referrerClient = InstallReferrerClient.newBuilder(context).build();

        referrerClient.startConnection(new InstallReferrerStateListener() {
            @Override
            public void onInstallReferrerSetupFinished(int responseCode) {
                if (responseCode == InstallReferrerClient.InstallReferrerResponse.OK) {
                    try {
                        ReferrerDetails details = referrerClient.getInstallReferrer();
                        JSObject result = new JSObject();
                        result.put("referrer", details.getInstallReferrer());
                        call.resolve(result);
                    } catch (Exception error) {
                        call.reject("Unable to read install referrer", error);
                    } finally {
                        referrerClient.endConnection();
                    }
                    return;
                }

                try {
                    referrerClient.endConnection();
                } catch (Exception ignored) {
                }
                call.resolve(new JSObject());
            }

            @Override
            public void onInstallReferrerServiceDisconnected() {
            }
        });
    }
}
