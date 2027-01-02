package com.dmvtransit.app;


import com.google.androidbrowserhelper.locationdelegation.LocationDelegationExtraCommandHandler;


public class DelegationService extends
        com.google.androidbrowserhelper.trusted.DelegationService {
    @Override
    public void onCreate() {
        super.onCreate();

        
            // First: answers the permission check without the library's blocked screen.
            registerExtraCommandHandler(new LocationPermissionCheck());
            registerExtraCommandHandler(new LocationDelegationExtraCommandHandler());
        
    }
}

